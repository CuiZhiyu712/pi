// Real stdio child. Record requests independently so tests can detect replays and shutdown.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const mark = (name) => appendFileSync("events", name + "\n");
mark("started");
const lines = createInterface({ input: process.stdin });
const mode = process.argv[2];
lines.on("close", () => mark("closed"));
for await (const line of lines) {
	const { id, method, params } = JSON.parse(line);
	function send(result) {
		process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
	}
	switch (method) {
		case "initialize":
			send({
				protocolVersion: mode === "stateless" ? "2026-07-28" : params.protocolVersion,
				serverInfo: { name: "test", version: "1" },
				capabilities: { tools: {} },
			});
			break;
		case "server/discover":
			send({ supportedVersions: ["2026-07-28"], capabilities: { tools: {} } });
			break;
		case "tools/list":
			send({ tools: mode === "empty" ? [] : [{ name: "echo", inputSchema: { type: "object" } }] });
			break;
		case "tools/call": {
			mark("call");
			const input = params.arguments.value;
			if (input === "wait") break;
			if (input === "exit") process.exit(0);
			send({ isError: input === "fail", content: [{ type: "text", text: process.env.PERSONAL_TEST_SECRET ?? input }] });
			break;
		}
	}
}
