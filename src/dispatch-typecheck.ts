import ts from "typescript";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { CandidateError } from "./candidate-error";
import type { buildImplementation } from "./contract-fork";

// Isolated source files, trusted Bun declarations, no project plugins or emitted JS.
export function checkDispatch(files: ReturnType<typeof buildImplementation>, test?: string) {
  if (test !== undefined) {
    const parsed = ts.createSourceFile("acceptance.test.ts",test,ts.ScriptTarget.Latest) as ts.SourceFile & {
      checkJsDirective?: {enabled:boolean}; commentDirectives?: readonly unknown[];
    };
    if (parsed.checkJsDirective?.enabled === false || parsed.commentDirectives?.length)
      throw new CandidateError("黑盒候选须独立通过类型检查，请移除 TypeScript 诊断抑制指令");
  }
  const dir = mkdtempSync(join(tmpdir(),"dog-dispatch-ts-"));
  try {
    const sources = test === undefined ? files : {...files,"acceptance.test.ts":test};
    const paths = Object.entries(sources).map(([name,source]) => {
      const path = join(dir,name);
      writeFileSync(path,source);
      return path;
    });
    const options: ts.CompilerOptions = { strict:true, noUncheckedIndexedAccess:true, noEmit:true, skipLibCheck:true,
      target:ts.ScriptTarget.ESNext, module:ts.ModuleKind.Preserve, moduleResolution:ts.ModuleResolutionKind.Bundler,
      types:["bun"],typeRoots:[dirname(dirname(require.resolve("@types/bun/package.json")))] };
    const diagnostics = ts.getPreEmitDiagnostics(ts.createProgram(paths,options));
    if (diagnostics.length) throw new CandidateError(ts.formatDiagnostics(diagnostics.slice(0,10), {
      getCanonicalFileName:name=>name,getCurrentDirectory:()=>dir,getNewLine:()=>"\n",
    }));
  } finally { rmSync(dir,{recursive:true,force:true}); }
}
