import { readOrders } from "./work-orders";
import { workflowCommand, workflowUsage } from "./workflow";

try {
  const [command, ...args] = Bun.argv.slice(2);
  let result: unknown;
  if (command === "workflow") {
    result = await workflowCommand(args);
  } else if (command === "orders" && (args.length === 0 || (args.length === 1 && args[0]?.trim()))) {
    result = readOrders(args[0]);
  } else {
    throw new Error(workflowUsage.join("\n"));
  }
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
