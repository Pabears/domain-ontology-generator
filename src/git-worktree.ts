import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { digest, ledgerPath, projectRoot, readOrders, type WorkOrder } from "./work-orders";
import { revisionDir, scopeOf, loadJson, type FileRef } from "./project-artifacts";
import type { WorktreeHost, TreeState } from "./worktree-lifecycle";

export interface TreeSpec { base:string; path:string }
export interface TreeReceipt extends TreeSpec { cwd:string; commit:string; patch:FileRef }

function git(cwd:string,...args:string[]) {
  return execFileSync("git",["--no-replace-objects","--literal-pathspecs","-c","core.hooksPath=/dev/null","-c","core.fsmonitor=false",
    "-c","core.fileMode=true","-c","core.ignoreStat=false","-c","color.ui=false","-c","commit.gpgSign=false",
    "-c","user.name=ddd_codegen","-c","user.email=ddd@localhost","-C",cwd,...args],
    {encoding:"utf8",stdio:["ignore","pipe","pipe"],maxBuffer:16*1024*1024});
}
function validPath(path:string) {
  return !path.includes("\\") && !path.includes("\0") && path.endsWith(".ts") &&
    path.split("/").every(part=>part && ![".","..",".git",".ddd_codegen"].includes(part.toLowerCase()));
}
export function validateTree(root:string,spec:TreeSpec) {
  if(!validPath(spec.path) || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(spec.base)) throw Error("需要完整 commit OID 和仓库内的 TypeScript 路径");
  if(realpathSync(root)!==root || git(root,"rev-parse","--show-toplevel").trimEnd()!==root ||
     git(root,"cat-file","-t",spec.base).trim()!=="commit") throw Error("项目根目录或基线 commit 无效");
  const entry=git(root,"ls-tree","-z",spec.base,"--",spec.path);
  if(!/^100(644|755) blob /.test(entry)) throw Error("工作树目标必须是基线中受跟踪的普通文件");
}
function committedOrder(order:WorkOrder):WorkOrder {
  const current=readOrders(order.id).find(item=>item.id===order.id && item.revision===order.revision);
  if(!current || scopeOf(current.id)?.project!==scopeOf(order.id)?.project) throw Error("缺少匹配工单修订的已提交证据");
  return current;
}
export function treeHost(order:WorkOrder,spec:TreeSpec) {
  const project=scopeOf(order.id)?.project;
  const root=project && projectRoot(project);
  if(!root) throw Error("工作树需要已登记项目");
  validateTree(root,spec);
  const parent=resolve(dirname(ledgerPath()),"worktrees");
  mkdirSync(parent,{recursive:true});
  const cwd=join(realpathSync(parent),digest(order.id)+"-r"+order.revision);
  const subject="ddd_codegen "+digest(order.id)+" r"+order.revision;
  function registered(){
    return git(root!,"worktree","list","--porcelain","-z").split("\0\0").some(block=>block.split("\0")[0]==="worktree "+cwd);
  }
  function head(){return git(cwd,"rev-parse","HEAD").trim();}
  function inspect():TreeState {
    const exists=lstatSync(cwd,{throwIfNoEntry:false});
    if(!exists) return registered() ? "foreign" : "absent";
    if(!exists.isDirectory() || !registered() || git(cwd,"rev-parse","--show-toplevel").trimEnd()!==cwd ||
       git(cwd,"rev-parse","--abbrev-ref","HEAD").trim()!=="HEAD") return "foreign";
    if(git(cwd,"status","--porcelain=v1","--untracked-files=all","--ignored"))return "dirty";
    if(head()===spec.base)return "base";
    const intent=committedOrder(order).events.findLast(e=>e.kind==="worktree-patch-intent");
    if(intent && git(cwd,"show","-s","--format=%P%n%s","HEAD").trimEnd()===spec.base+"\n"+subject &&
       git(cwd,"diff","--no-renames","--name-only","-z",spec.base,"HEAD")===spec.path+"\0") {
      const candidate=loadJson(revisionDir(order.id,order.revision),"candidate",intent.data as FileRef);
      if(typeof candidate.content==="string" && git(cwd,"show","HEAD:"+spec.path)===candidate.content)return "candidate";
    }
    return "foreign";
  }
  function snapshot(content:string){
    if(inspect()!=="candidate" || git(cwd,"show","HEAD:"+spec.path)!==content) throw Error("候选提交或内容不匹配");
    return {commit:head(),patch:git(cwd,"diff","--binary","--full-index","--no-color","--no-ext-diff","--no-textconv",
      "--src-prefix=a/","--dst-prefix=b/",spec.base,"HEAD","--",spec.path)};
  }
  const host:WorktreeHost={
    async inspect(){return inspect();},
    async add(base){if(base!==spec.base)throw Error("基线不匹配");git(root,"worktree","add","--detach",cwd,base);},
    async baseContent(){return git(root,"show",spec.base+":"+spec.path);},
    async commit(content){
      if(inspect()!=="base")throw Error("工作树不在干净基线");
      const file=join(cwd,spec.path);
      if(realpathSync(file)!==file || !lstatSync(file).isFile() || readFileSync(file,"utf8")!==await host.baseContent())
        throw Error("工作树目标文件与基线不一致");
      writeFileSync(file,content);
      git(cwd,"add","--",spec.path);
      git(cwd,"commit","-m",subject);
    },
    async snapshot(content){return snapshot(content);},
    async archived(){
      const receipt=treeReceipt(committedOrder(order));
      if(!receipt || receipt.base!==spec.base || receipt.path!==spec.path || receipt.commit!==head() || receipt.cwd!==cwd)return false;
      const archive=loadJson(revisionDir(order.id,order.revision),"git-patch",receipt.patch);
      return archive.commit===receipt.commit && archive.base===spec.base && archive.path===spec.path &&
        archive.patch===snapshot(git(cwd,"show","HEAD:"+spec.path)).patch;
    },
    async remove(){git(root,"worktree","remove",cwd);}
  };
  return {host,cwd};
}
export function treeReceipt(order:WorkOrder):TreeReceipt|undefined {
  return (order.events.findLast(e=>e.kind==="candidate_ready")?.data as {worktree?:TreeReceipt}|undefined)?.worktree;
}
export async function verifiedTree(order:WorkOrder) {
  const receipt=treeReceipt(committedOrder(order));
  if(!receipt)throw Error("需要已固定的工作树候选");
  const {host,cwd}=treeHost(order,receipt);
  if(await host.inspect()!=="candidate" || !await host.archived())throw Error("工作树候选与归档不一致");
  return {cwd,commit:receipt.commit};
}
