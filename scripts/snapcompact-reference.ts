/** Offline reference only; install @oh-my-pi/snapcompact@19.8.6 separately. */
import { normalize, renderMany, resolveShapeForText } from "@oh-my-pi/snapcompact";

const request = JSON.parse(await Bun.stdin.text());
if (typeof request.text !== "string" || typeof request.model !== "string") {
  throw new Error("Expected text and model strings");
}
const model = { api: "openai-completions" as const, id: request.model, provider: "llama.cpp" };
const shape = resolveShapeForText(request.text, model);
const images = await renderMany(request.text, { shape });
console.log(JSON.stringify({ normalized: normalize(request.text), shape, images }));
