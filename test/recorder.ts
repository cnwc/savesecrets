/**
 * Test-only assistant extension: records every outgoing provider payload as
 * one JSON line to RECORDER_OUT, after earlier extensions' handlers ran.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { appendFileSync } from "node:fs";

export default function (pi: ExtensionAPI) {
	pi.on("before_provider_request", (event) => {
		const out = process.env.RECORDER_OUT;
		if (out) appendFileSync(out, `${JSON.stringify(event.payload)}\n`, "utf8");
	});
}
