"use strict";
/**
 * The probe matrix: one tool-call input per agent, chosen so the agent is
 * told to run a tool that the gateway can actually execute server-side
 * (BUILTIN_TOOLS = get_time, calculate). Every probe is paired with a
 * domain-matching question so keyword routing and explicit routing agree.
 *
 * rule: a probe's `expect` field is what the answer must show for the
 * agent to count as "response: pass" — a fixed string for a tool result,
 * or a predicate keyword for a plain answer.
 */
const PROBES = {
  "code-guru": {
    question: "You are reviewing system architecture and design patterns. What single structural rule matters most for module boundaries? Answer in one short paragraph.",
    toolInput: "Architecture / design pattern check before refactor: run the calculate tool with expression (12 + 8) * 3 and report the exact number.",
    expectTool: "60",
  },
  "bug-hunter": {
    question: "You are debugging a crash. In one short paragraph, what is the first step to find the root cause?",
    toolInput: "Debugging root cause check: run the get_time tool and tell me the exact ISO timestamp it returned.",
    expectTool: /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/,
  },
  "security-hero": {
    question: "You are running a security audit. In one short paragraph, name the single OWASP risk most often missed in auth code.",
    toolInput: "Security vulnerability / injection rehearsed incident: run the calculate tool with expression 2 ^ 10 and report the exact number.",
    expectTool: "1024",
  },
  "perf-wizard": {
    question: "You are tuning performance and latency. In one short paragraph, when is caching the wrong first answer?",
    toolInput: "Performance / latency measurement sanity check: run the get_time tool and report the exact ISO timestamp it returned.",
    expectTool: /^\d{4}-\d{2}-\d{2}T/,
  },
  "doc-king": {
    question: "You are writing API documentation. In one short paragraph, what must every endpoint entry contain?",
    toolInput: "Documentation check (README / API docs): run the calculate tool with expression 7 * 6 and report the exact number.",
    expectTool: "42",
  },
  "qa-tyrant": {
    question: "You are the QA release gate. In one short paragraph, which edge case do teams always skip?",
    toolInput: "Test coverage / quality edge case release check: run the get_time tool and report the exact ISO timestamp it returned.",
    expectTool: /^\d{4}-\d{2}-\d{2}T/,
  },
  "team-heart": {
    question: "You are the team coordinator. In one short paragraph, how do you handle a coordination conflict over an architecture decision?",
    toolInput: "Team coordination and morale check: run the calculate tool with expression 9 + 9 and report the exact number.",
    expectTool: "18",
  },
  "customer-experience-specialist": {
    question: "You are the customer experience specialist. In one short paragraph, how should a delivery complaint be answered?",
    toolInput: "Customer complaint about order delivery and stock: run the calculate tool with expression 200 - 45 and report the exact number.",
    expectTool: "155",
  },
  "ecommerce-operations-analyst": {
    question: "You are the ecommerce operations analyst. In one short paragraph, what is the first metric to watch for inventory and pricing?",
    toolInput: "Ecommerce inventory and logistics check: run the calculate tool with expression 15 * 4 and report the exact number.",
    expectTool: "60",
  },
};

// MCP probe arguments: the exact inputs each MCP tool accepts (from the
// inputSchema, not guessed) — the point is that they must actually execute.
const MCP_PROBES = [
  { method: "initialize", params: { protocolVersion: undefined, capabilities: {}, clientInfo: { name: "zc-agent-matrix-report", version: "1.0.0" } } },
  { method: "ping", params: {} },
  { method: "tools/list", params: {} },
  { method: "tools/call", tool: "get_time", args: {} },
  { method: "tools/call", tool: "calculate", args: { expression: "6 * 7" } },
  { method: "tools/call", tool: "calculate", args: { expression: "1 +" } }, // expected: an honest tool error
  { method: "tools/call", tool: "no_such_tool", args: {} }, // expected: unknown-tool
];

module.exports = { PROBES, MCP_PROBES };
