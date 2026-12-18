// Skills — Phase F.
// One canonical skill form, a YAML-frontmatter Markdown parser, and an
// on-demand loader. A skill is a file, not a database row: it lives at
// skills/<name>.md inside a project's working directory, and the disk is
// the source — there is no skill registry and no DB table for skills.
//
// "EML" (PLAN-V2 section 10) is read here as YAML-frontmatter Markdown —
// the format Claude Code SKILL.md and Cursor .mdc files use. That reading
// was written down in the plan but never re-confirmed with the user; it is
// recorded as an interpretation in PHASE-F-SKILLS.md, not as a fact.
//
// The core does no input/output of its own and has no require calls. The
// loader takes an injected working-dir manager (Phase E step 2) and calls
// only its readFile/listFiles methods, so every path check — slug,
// realpath walk, symlink refusal — is the manager's, not a second copy
// here. The loader never guesses: a missing or malformed field is a hard
// error, never a default.
//
// What the loader does NOT do: trigger matching. The caller decides which
// skill a user input needs (its own keyword table or router) and asks for
// it by name. The loader loads exactly one skill per call and never scans
// all skill files to pick one. listSkills returns names only, for
// discovery; loading is what validates.
//
// What is out of scope here: shared/global skills. PLAN-V2 section 11
// keeps a global (shared, mostly read-only) root beside the per-project
// working directory; that root belongs to Phase I (paths). This phase
// loads skills from one project's working directory only.
"use strict";

const SKILL_DIR = "skills";
const SKILL_NAME_RE = /^[a-z0-9][a-z0-9-_]{0,63}$/;
const MAX_SKILL_NAME = 64;
const SEMVER_RE = /^\d+\.\d+\.\d+$/;
// Chosen limits, documented not hidden: a skill is short instructions, not
// a book. The 1 MB file cap is this phase's own choice; the working-dir
// write cap (16 MB, audit syllabus ceiling) does not apply to reads.
const MAX_SKILL_FILE_BYTES = 1024 * 1024;
const MAX_DESCRIPTION_CHARS = 2000;
const MAX_INSTRUCTIONS_CHARS = 256 * 1024;
const MAX_LIST_ITEMS = 200;
const MAX_LIST_ITEM_CHARS = 500;

// Frontmatter keys the parser accepts. Anything else is a hard error: a
// mistyped key (descripton) must fail loudly instead of silently dropping
// metadata. "tools" is an alias for "toolsAllowed"; giving both is an
// error because the two would disagree about what the skill may use.
const FRONTMATTER_KEYS = [
  "name",
  "description",
  "version",
  "triggers",
  "steps",
  "tools",
  "toolsAllowed",
  "inputs",
  "outputs",
  "limits",
];
const LIST_FIELDS = ["triggers", "steps", "toolsAllowed", "inputs", "outputs", "limits"];

class SkillError extends Error {
  constructor(detail) {
    super(detail);
    this.name = "SkillError";
    this.code = "ZC_SKILL";
  }
}

function fail(message) {
  throw new SkillError(message);
}

function shortError(error) {
  return String((error && error.message) || error).slice(0, 200);
}

function isPlainObject(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

// Same slug rule as the project slug in web (web-interpreter and
// working-dir). Kept in sync by test; a shared validators module would own
// it once one exists. Project names are normalized by the manager
// (trim + lowercase); skill names are NOT normalized here — a skill name is
// a file name, and the file must declare exactly its own slug.
function validateSkillName(raw) {
  const name = typeof raw === "string" ? raw : "";
  if (!name) fail("skill name is empty");
  if (name.length > MAX_SKILL_NAME) fail("skill name too long");
  if (!SKILL_NAME_RE.test(name)) {
    fail("skill name must be a slug: lowercase letters, digits, - or _, starting with a letter or digit");
  }
  return name;
}

function validateProjectSlug(raw) {
  const name = String(raw || "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  if (!name) fail("project name is empty");
  if (name.length > MAX_SKILL_NAME) fail("project name too long");
  if (!SKILL_NAME_RE.test(name)) {
    fail("project name must be a slug: lowercase letters, digits, - or _, starting with a letter or digit");
  }
  return name;
}

// ---------------------------------------------------------------------------
// YAML subset parser. Supports only what skill frontmatter needs:
//   key: scalar            (plain, single-quoted, double-quoted)
//   key: [a, b, "c d"]     (flow list)
//   key:
//     - item               (block list, 0 or 2 spaces of indent)
//   # full-line comments, blank lines, trailing " # comment" on plain scalars
// Everything else is a hard error: nested maps, tabs, anchors, duplicate
// keys, list items without a key, a key left with neither scalar nor list.
// Full YAML is deliberately not implemented — that is a separate project.
function parseScalar(raw, lineNo) {
  const text = raw.trim();
  if (text === "") fail("empty scalar at line " + lineNo);
  if (text[0] === '"') {
    if (text.length < 2 || text[text.length - 1] !== '"') {
      fail("unterminated double-quoted string at line " + lineNo);
    }
    const inner = text.slice(1, -1);
    let out = "";
    for (let i = 0; i < inner.length; i += 1) {
      if (inner[i] === "\\") {
        const next = inner[i + 1];
        if (next === "n") out += "\n";
        else if (next === "t") out += "\t";
        else if (next === '"') out += '"';
        else if (next === "\\") out += "\\";
        else fail("unsupported escape \\" + (next || "") + " at line " + lineNo);
        i += 1;
      } else if (inner[i] === '"') {
        fail("unescaped quote inside double-quoted string at line " + lineNo);
      } else {
        out += inner[i];
      }
    }
    return out;
  }
  if (text[0] === "'") {
    if (text.length < 2 || text[text.length - 1] !== "'") {
      fail("unterminated single-quoted string at line " + lineNo);
    }
    return text.slice(1, -1).replace(/''/g, "'");
  }
  if (/^[\[\]{}\*&!|>@`%'"#]/.test(text)) {
    fail("unsupported YAML construct at line " + lineNo);
  }
  if (text.includes(": ")) {
    fail("plain scalar must not contain ': ' at line " + lineNo);
  }
  const hash = text.indexOf(" #");
  const cut = hash >= 0 ? text.slice(0, hash).trim() : text;
  if (cut === "true") return true;
  if (cut === "false") return false;
  if (/^-?\d+$/.test(cut)) return parseInt(cut, 10);
  if (/^-?\d+\.\d+$/.test(cut)) return parseFloat(cut);
  return cut;
}

function parseFlowList(raw, lineNo) {
  const text = raw.trim();
  if (!text.endsWith("]")) fail("unterminated flow list at line " + lineNo);
  const inner = text.slice(1, -1).trim();
  if (inner === "") return [];
  const items = [];
  let cur = "";
  let quote = "";
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (quote) {
      cur += ch;
      if (ch === quote) quote = "";
      else if (ch === "\\" && quote === '"') {
        cur += inner[i + 1] || "";
        i += 1;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === ",") {
      items.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (quote) fail("unterminated quoted string in flow list at line " + lineNo);
  items.push(cur);
  return items.map((item) => parseScalar(item, lineNo));
}

function parseFrontmatter(text) {
  const source = String(text || "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = source.split("\n");
  const out = {};
  let listKey = null;
  let listItems = null;

  function closeList(lineNo) {
    if (listKey !== null) {
      if (listItems.length === 0) fail("key '" + listKey + "' expects a list, none given (line " + lineNo + ")");
      out[listKey] = listItems;
      listKey = null;
      listItems = null;
    }
  }

  for (let i = 0; i < lines.length; i += 1) {
    const lineNo = i + 1;
    const line = lines[i];
    if (line.includes("\t")) fail("tabs are not allowed in frontmatter (line " + lineNo + ")");
    if (/^\s*$/.test(line)) {
      closeList(lineNo);
      continue;
    }
    if (/^\s*#/.test(line)) {
      closeList(lineNo);
      continue;
    }
    const itemMatch = /^(\s*)-(\s+|$)(.*)$/.exec(line);
    if (itemMatch) {
      if (itemMatch[1].length > 2) fail("list item indent must be 0 or 2 spaces (line " + lineNo + ")");
      if (listKey === null) fail("list item without a key (line " + lineNo + ")");
      if (itemMatch[3].trim() === "") fail("empty list item (line " + lineNo + ")");
      listItems.push(parseScalar(itemMatch[3], lineNo));
      continue;
    }
    const keyMatch = /^([A-Za-z0-9][A-Za-z0-9_-]*):(.*)$/.exec(line);
    if (!keyMatch) {
      if (/^\s+\S/.test(line)) fail("nested mapping is not supported (line " + lineNo + ")");
      fail("cannot parse frontmatter line " + lineNo + ": " + line.slice(0, 80));
    }
    closeList(lineNo);
    const key = keyMatch[1];
    const rest = keyMatch[2];
    if (!FRONTMATTER_KEYS.includes(key)) fail("unknown frontmatter key '" + key + "' (line " + lineNo + ")");
    if (Object.prototype.hasOwnProperty.call(out, key)) {
      fail("duplicate frontmatter key '" + key + "' (line " + lineNo + ")");
    }
    if (rest.trim() === "") {
      listKey = key;
      listItems = [];
      continue;
    }
    const value = rest.trim();
    if (value[0] === "[") {
      // A trailing " # comment" after the closing bracket is allowed; the
      // list itself must still end with "]".
      const closeIdx = value.lastIndexOf("]");
      const tail = closeIdx >= 0 ? value.slice(closeIdx + 1).trim() : "";
      if (closeIdx < 0 || (tail !== "" && tail[0] !== "#")) {
        fail("unterminated flow list at line " + lineNo);
      }
      out[key] = parseFlowList(value.slice(0, closeIdx + 1), lineNo);
    } else {
      out[key] = parseScalar(value, lineNo);
    }
  }
  closeList(lines.length + 1);
  return out;
}

// ---------------------------------------------------------------------------
// Canonical skill form. Required: name, description, version, instructions
// (the Markdown body). Optional lists default to [] when absent — that is
// the defined canonical normalization, not a guessed default for required
// data: a skill with no triggers simply has no triggers. A present list
// must be an array of non-empty strings; anything else is rejected.
function asStringList(value, field) {
  if (value === undefined) return [];
  if (typeof value === "string") return [value];
  if (!Array.isArray(value)) fail("skill field '" + field + "' must be a string or a list of strings");
  if (value.length > MAX_LIST_ITEMS) fail("skill field '" + field + "' has too many items");
  return value.map((item) => {
    if (typeof item !== "string") fail("skill field '" + field + "' must contain strings only");
    const trimmed = item.trim();
    if (!trimmed) fail("skill field '" + field + "' must not contain empty items");
    if (trimmed.length > MAX_LIST_ITEM_CHARS) fail("skill field '" + field + "' item too long");
    return trimmed;
  });
}

function validateSkill(skill, opts) {
  const options = opts || {};
  if (!isPlainObject(skill)) fail("skill must be an object");
  const allowed = ["name", "description", "version", "instructions",
    "triggers", "steps", "toolsAllowed", "inputs", "outputs", "limits"];
  for (const key of Object.keys(skill)) {
    if (!allowed.includes(key)) fail("unknown skill field '" + key + "'");
  }
  const name = validateSkillName(skill.name);
  if (options.fileName) {
    const base = String(options.fileName).replace(/\.md$/i, "");
    if (base !== name) {
      fail("skill name '" + name + "' does not match file name '" + options.fileName + "'");
    }
  }
  if (typeof skill.description !== "string" || !skill.description.trim()) {
    fail("skill description must be a non-empty string");
  }
  const description = skill.description.trim();
  if (description.length > MAX_DESCRIPTION_CHARS) fail("skill description too long");
  if (typeof skill.version !== "string" || !SEMVER_RE.test(skill.version.trim())) {
    fail("skill version must be a string like 1.2.3");
  }
  if (typeof skill.instructions !== "string" || !skill.instructions.trim()) {
    fail("skill instructions must be a non-empty string");
  }
  const instructions = skill.instructions.trim();
  if (instructions.length > MAX_INSTRUCTIONS_CHARS) fail("skill instructions too long");
  return {
    name,
    description,
    version: skill.version.trim(),
    instructions,
    triggers: asStringList(skill.triggers, "triggers"),
    steps: asStringList(skill.steps, "steps"),
    toolsAllowed: asStringList(skill.toolsAllowed, "toolsAllowed"),
    inputs: asStringList(skill.inputs, "inputs"),
    outputs: asStringList(skill.outputs, "outputs"),
    limits: asStringList(skill.limits, "limits"),
  };
}

// Split a skill file into frontmatter + body and return the canonical form.
// The file must start with "---" and have a closing "---"; a file without
// frontmatter is not a skill and is rejected, not read as body-only.
function parseSkillText(text, fileName) {
  const source = String(text || "").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = source.split("\n");
  if (lines.length < 2 || lines[0].trim() !== "---") {
    fail("skill file must start with a --- frontmatter block");
  }
  let close = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i].trim() === "---") {
      close = i;
      break;
    }
  }
  if (close < 0) fail("skill file frontmatter has no closing ---");
  const meta = parseFrontmatter(lines.slice(1, close).join("\n"));
  if (meta.tools !== undefined && meta.toolsAllowed !== undefined) {
    fail("skill file gives both 'tools' and 'toolsAllowed'");
  }
  const candidate = {
    name: meta.name,
    description: meta.description,
    version: meta.version,
    instructions: lines.slice(close + 1).join("\n"),
    triggers: meta.triggers,
    steps: meta.steps,
    toolsAllowed: meta.toolsAllowed !== undefined ? meta.toolsAllowed : meta.tools,
    inputs: meta.inputs,
    outputs: meta.outputs,
    limits: meta.limits,
  };
  return validateSkill(candidate, { fileName: fileName || "" });
}

function skillFileRel(name) {
  return SKILL_DIR + "/" + validateSkillName(name) + ".md";
}

// ---------------------------------------------------------------------------
// On-demand loader. Takes a working-dir manager (Phase E step 2); only its
// readFile/listFiles methods are used, so the boundary stays the manager's.
function createSkillLoader(options) {
  const opts = options || {};
  const workingDir = opts.workingDir;
  if (!workingDir || typeof workingDir !== "object") fail("a working-dir manager is required");
  if (typeof workingDir.readFile !== "function") fail("working-dir manager is missing readFile");
  if (typeof workingDir.listFiles !== "function") fail("working-dir manager is missing listFiles");

  async function loadSkill(project, name) {
    const projectName = validateProjectSlug(project);
    const skillName = validateSkillName(name);
    const rel = skillFileRel(skillName);
    let content;
    try {
      content = await workingDir.readFile(projectName, rel);
    } catch (error) {
      fail("cannot load skill '" + skillName + "': " + shortError(error));
    }
    if (typeof content !== "string") fail("cannot load skill '" + skillName + "': unreadable content");
    const bytes = new TextEncoder().encode(content).length;
    if (bytes > MAX_SKILL_FILE_BYTES) {
      fail("skill file '" + skillName + "' too large: max " + MAX_SKILL_FILE_BYTES + " bytes");
    }
    return parseSkillText(content, skillName + ".md");
  }

  // Names only — listing never parses a file, so discovery stays cheap and
  // a broken skill file does not break the list. A missing skills/ directory
  // means no skills, not an error; any other list failure propagates.
  async function listSkills(project) {
    const projectName = validateProjectSlug(project);
    let names;
    try {
      names = await workingDir.listFiles(projectName, SKILL_DIR);
    } catch (error) {
      if (shortError(error).includes("ENOENT")) return [];
      throw error;
    }
    const out = [];
    for (const entry of names || []) {
      if (typeof entry !== "string" || !entry.toLowerCase().endsWith(".md")) continue;
      const base = entry.slice(0, -3);
      if (!SKILL_NAME_RE.test(base)) continue;
      out.push(base);
    }
    return out.sort();
  }

  return { loadSkill, listSkills };
}

module.exports = {
  SKILL_DIR,
  SKILL_NAME_RE,
  MAX_SKILL_NAME,
  MAX_SKILL_FILE_BYTES,
  MAX_DESCRIPTION_CHARS,
  MAX_INSTRUCTIONS_CHARS,
  SEMVER_RE,
  FRONTMATTER_KEYS,
  SkillError,
  validateSkillName,
  validateProjectSlug,
  parseScalar,
  parseFlowList,
  parseFrontmatter,
  validateSkill,
  parseSkillText,
  skillFileRel,
  createSkillLoader,
};
