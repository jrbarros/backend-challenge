// Keeps the domain pure: every non-test file under a `domain` folder of src may import only relative files that are themselves in a domain
// folder, `node:crypto` and `canonicalize`, and may not use a decorator. The framework, the ORM, the driver, the SDK and the logger stay
// outside, so the rules can be tested and read without any of them. `bun scripts/check-domain-purity.ts` lists the findings and exits 1.
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const ALLOWED_PACKAGES = new Set(["node:crypto", "canonicalize"]);

export function domainFiles(root: string): string[] {
  const src = join(root, "src");
  try {
    return (readdirSync(src, { recursive: true }) as string[])
      .filter(
        (f) =>
          f.endsWith(".ts") &&
          !f.endsWith(".test.ts") &&
          f.split("/").includes("domain"),
      )
      .map((f) => join(src, f))
      .sort();
  } catch {
    return [];
  }
}

// Comments out, line numbers kept: a comment becomes an empty line.
const withoutComments = (source: string) =>
  source
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ""))
    .replace(/\/\/.*$/gm, "");

export function checkDomainPurity(root: string): string[] {
  const findings: string[] = [];
  for (const file of domainFiles(root)) {
    const shown = file.slice(root.length + 1);
    withoutComments(readFileSync(file, "utf8"))
      .split("\n")
      .forEach((line, i) => {
        const at = `${shown}:${i + 1}`;
        if (/^\s*@[A-Za-z]/.test(line))
          findings.push(`${at} uses a decorator: ${line.trim()}`);
        for (const match of line.matchAll(
          /(?:\bfrom|\bimport|\brequire)\s*\(?\s*['"]([^'"]+)['"]/g,
        )) {
          const target = match[1]!;
          if (target.startsWith(".")) {
            const resolved = resolve(dirname(file), target);
            if (!resolved.slice(root.length).split("/").includes("domain"))
              findings.push(
                `${at} reaches out of the domain: import "${target}"`,
              );
          } else if (!ALLOWED_PACKAGES.has(target)) {
            findings.push(
              `${at} imports "${target}", which the domain may not depend on`,
            );
          }
        }
      });
  }
  return findings;
}

if (import.meta.main) {
  const findings = checkDomainPurity(process.cwd());
  for (const finding of findings) console.error(finding);
  if (findings.length) process.exit(1);
  console.log(`domain is pure (${domainFiles(process.cwd()).length} files)`);
}
