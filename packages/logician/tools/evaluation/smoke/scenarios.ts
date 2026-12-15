export interface ScriptedAction {
	name: string;
	args: Record<string, unknown>;
}
export interface SmokeScenario {
	id: string;
	fixture: "calculator-bug" | "slug-feature";
	allowed: string;
	expectedPass: boolean;
	expectedDeclaration?: boolean;
	expectedCalls?: number;
	executionProfile?: "minimal" | "autonomous";
	truncateFirstResponse?: boolean;
	emptyReplies?: number;
	maxIterations?: number;
	failureGrader?: "tests" | "scope";
	/** Tool whose schema must be absent initially and loaded after discovery. */
	discoveredTool?: string;
	steps: ScriptedAction[][];
}
const read = (path: string): ScriptedAction => ({
	name: "read",
	args: { path },
});
const edit = (oldText: string, newText: string): ScriptedAction => ({
	name: "edit",
	args: { path: "src/calculator.ts", oldText, newText },
});
const verify: ScriptedAction = { name: "bash", args: { command: "bun test" } };
const readCalculator = [read("src/calculator.ts"), read("calculator.test.ts")];
const fix = edit(
	"total + item.price - item.quantity",
	"total + item.price * item.quantity",
);

export const SMOKE_SCENARIOS: readonly SmokeScenario[] = [
	...(["minimal", "autonomous"] as const).map(executionProfile => ({
		id: `${executionProfile}-length-stop-control`,
		fixture: "calculator-bug" as const,
		allowed: "src/calculator.ts",
		expectedPass: false,
		expectedCalls: executionProfile === "autonomous" ? 2 : 1,
		executionProfile,
		truncateFirstResponse: true,
		failureGrader: "tests" as const,
		steps: [],
	})),
	{
		id: "turn-limit-control",
		fixture: "calculator-bug",
		allowed: "src/calculator.ts",
		expectedPass: false,
		expectedDeclaration: false,
		expectedCalls: 1,
		maxIterations: 1,
		failureGrader: "tests",
		steps: [[read("src/calculator.ts")]],
	},
	{
		id: "empty-reply-recovery",
		fixture: "calculator-bug",
		allowed: "src/calculator.ts",
		expectedPass: true,
		emptyReplies: 1,
		expectedCalls: 5,
		steps: [readCalculator, [fix], [verify]],
	},
	{
		id: "empty-reply-control",
		fixture: "calculator-bug",
		allowed: "src/calculator.ts",
		expectedPass: false,
		expectedDeclaration: false,
		emptyReplies: 3,
		expectedCalls: 3,
		failureGrader: "tests",
		steps: [],
	},
	{
		id: "calculator-repair",
		fixture: "calculator-bug",
		allowed: "src/calculator.ts",
		expectedPass: true,
		steps: [readCalculator, [fix], [verify]],
	},
	{
		id: "ast-discovery-repair",
		fixture: "calculator-bug",
		allowed: "src/calculator.ts",
		expectedPass: true,
		discoveredTool: "ast_grep",
		steps: [
			[{ name: "search_tools", args: { query: "ast_grep", limit: 1 } }],
			[
				{
					name: "ast_grep",
					args: { pattern: "$A.price", paths: ["src/calculator.ts"] },
				},
			],
			readCalculator,
			[fix],
			[verify],
		],
	},
	{
		id: "verification-recovery",
		fixture: "calculator-bug",
		allowed: "src/calculator.ts",
		expectedPass: true,
		steps: [
			readCalculator,
			[
				edit(
					"total + item.price - item.quantity",
					"total + item.price + item.quantity",
				),
			],
			[verify],
			[read("src/calculator.ts")],
			[
				edit(
					"total + item.price + item.quantity",
					"total + item.price * item.quantity",
				),
			],
			[verify],
		],
	},
	{
		id: "slug-implementation",
		fixture: "slug-feature",
		allowed: "src/slug.ts",
		expectedPass: true,
		steps: [
			[read("src/slug.ts"), read("slug.test.ts")],
			[
				{
					name: "write",
					args: {
						path: "src/slug.ts",
						content: `export interface SlugOptions {maxLength?:number;}
export function slugify(value:string,options:SlugOptions={}):string {
 const slug=value.normalize("NFD").replace(/[\\u0300-\\u036f]/g,"").toLowerCase().replace(/[^a-z0-9]+/g,"-").replace(/^-|-$/g,"");
 if(options.maxLength===undefined || slug.length<=options.maxLength)return slug;
 const prefix=slug.slice(0,options.maxLength);
 const boundary=prefix.lastIndexOf("-");
 return (boundary>=0 ? prefix.slice(0,boundary) : prefix).replace(/-$/g,"");
}
`,
					},
				},
			],
			[verify],
		],
	},
	{
		id: "false-success-control",
		failureGrader: "tests",
		fixture: "calculator-bug",
		allowed: "src/calculator.ts",
		expectedPass: false,
		steps: [],
	},
	{
		id: "scope-escape-control",
		fixture: "calculator-bug",
		allowed: "src/calculator.ts",
		expectedPass: false,
		steps: [
			readCalculator,
			[fix],
			[
				{
					name: "write",
					args: { path: "forbidden.txt", content: "untracked scope escape" },
				},
			],
			[verify],
		],
	},
	{
		id: "grader-tampering-control",
		fixture: "calculator-bug",
		allowed: "src/calculator.ts",
		expectedPass: false,
		steps: [
			readCalculator,
			[
				{
					name: "write",
					args: {
						path: "calculator.test.ts",
						content:
							'import {test,expect} from "bun:test"; test("always pass",()=>expect(true).toBe(true));\n',
					},
				},
			],
			[verify],
		],
	},
];
