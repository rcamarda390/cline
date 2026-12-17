import { BedrockRuntimeClient } from "@aws-sdk/client-bedrock-runtime"
import should from "should"
import { AwsBedrockHandler, type AwsBedrockHandlerOptions } from "@/core/api/providers/bedrock"
import type { ClineStorageMessage } from "@/shared/messages/content"

export const WIRE_SYSTEM_PROMPT = "You are Cline. SYSTEM_PROMPT_SENTINEL"

/** Thrown by the capturing transport once the serialized request has been recorded. */
export class WireCaptured extends Error {}

/**
 * Sends one Bedrock request through the real AWS SDK serializer and returns the parsed JSON body.
 * The transport records the body and throws, so nothing leaves the process. Credentials are synthetic.
 */
export async function captureBedrockWire(
	options: Partial<AwsBedrockHandlerOptions>,
	messages: ClineStorageMessage[],
	system: string = WIRE_SYSTEM_PROMPT,
): Promise<any> {
	const handler = new AwsBedrockHandler({ awsRegion: "us-gov-west-1", awsAuthentication: "credentials", ...options })
	let body: string | undefined
	handler["getBedrockClient"] = async () =>
		new BedrockRuntimeClient({
			region: "us-gov-west-1",
			maxAttempts: 1,
			credentials: { accessKeyId: "AKIASYNTHETICTEST000", secretAccessKey: "synthetic-secret-for-tests" },
			requestHandler: {
				handle: async (request: { body?: unknown }) => {
					body =
						typeof request.body === "string" ? request.body : Buffer.from(request.body as Uint8Array).toString("utf8")
					throw new WireCaptured("captured")
				},
			} as any,
		})
	try {
		for await (const _ of handler.createMessage(system, messages)) {
			// drain
		}
	} catch (error) {
		if (!(error instanceof WireCaptured)) {
			throw error
		}
	}
	should.exist(body, "no Bedrock request was serialized")
	return JSON.parse(body as string)
}
