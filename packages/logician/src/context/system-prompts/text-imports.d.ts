/** Bun's explicit text loader embeds Markdown in source and standalone builds. */
declare module "*.md" {
	const content: string;
	export default content;
}
