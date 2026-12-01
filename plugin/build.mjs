// Builds the plugin into a local plugin file without Studio: node plugin/build.mjs [output]
// (default plugin/build/Tether.rbxmx). Copy it into %LOCALAPPDATA%\Roblox\Plugins and restart Studio.
// The source tree uses Script Sync's naming, read with the daemon's own rules.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.join(HERE, "src", "Tether");
const output = path.resolve(process.argv[2] ?? path.join(HERE, "build", "Tether.rbxmx"));

const SUFFIX = { ".server": "Script", ".client": "Script", ".legacy": "Script", ".plugin": "Script", ".local": "LocalScript" };
const RUN_CONTEXT = { ".server": 1, ".client": 2, ".legacy": 0, ".plugin": 3 };

function decode(fileName) {
  const match = /^(.*)\.luau$/.exec(fileName);
  if (!match) return null;
  let base = match[1];
  let className = "ModuleScript";
  let runContext;
  const dot = base.lastIndexOf(".");
  if (dot > 0 && SUFFIX[base.slice(dot)]) {
    className = SUFFIX[base.slice(dot)];
    runContext = RUN_CONTEXT[base.slice(dot)];
    base = base.slice(0, dot);
  }
  return { name: base, className, runContext };
}

function readDir(dir, name) {
  const node = { className: "Folder", name, children: [] };
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      node.children.push(readDir(full, entry.name));
      continue;
    }
    const decoded = decode(entry.name);
    if (!decoded) continue;
    const source = fs.readFileSync(full, "utf8").replace(/\r\n/g, "\n");
    if (decoded.name === "init") Object.assign(node, { className: decoded.className, runContext: decoded.runContext, source });
    else node.children.push({ ...decoded, source, children: [] });
  }
  return node;
}

const root = readDir(ROOT_DIR, "Tether");
root.className = "Script";
root.runContext = 3; // Enum.RunContext.Plugin

let referent = 0;
const cdata = (text) => `<![CDATA[${text.replace(/]]>/g, "]]]]><![CDATA[>")}]]>`;
const escape = (text) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function item(node, depth) {
  const pad = "\t".repeat(depth);
  const lines = [`${pad}<Item class="${node.className}" referent="RBX${referent++}">`, `${pad}\t<Properties>`, `${pad}\t\t<string name="Name">${escape(node.name)}</string>`];
  if (node.source !== undefined) lines.push(`${pad}\t\t<ProtectedString name="Source">${cdata(node.source)}</ProtectedString>`);
  if (node.runContext !== undefined) lines.push(`${pad}\t\t<token name="RunContext">${node.runContext}</token>`);
  lines.push(`${pad}\t</Properties>`);
  for (const child of node.children) lines.push(item(child, depth + 1));
  lines.push(`${pad}</Item>`);
  return lines.join("\n");
}

const count = (node) => 1 + node.children.reduce((sum, child) => sum + count(child), 0);
const xml = [
  `<roblox xmlns:xmime="http://www.w3.org/2005/05/xmlmime" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:noNamespaceSchemaLocation="http://www.roblox.com/roblox.xsd" version="4">`,
  item(root, 1),
  `</roblox>`,
  "",
].join("\n");
fs.mkdirSync(path.dirname(output), { recursive: true });
fs.writeFileSync(output, xml, "utf8");
console.log(`Wrote ${output} (${count(root)} instances)`);
