/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

const SECRET_RE = /\u27e6secret:[^\u27e7]+\u27e7/g;

function oneAgentDir() {
  return PathUtils.join(PathUtils.profileDir, "oneagent");
}

function redact(value, secrets = []) {
  let str = typeof value === "string" ? value : JSON.stringify(value ?? null);
  if (!str) {
    return str;
  }
  str = str.replace(SECRET_RE, "[secret-handle]");
  for (const s of secrets) {
    if (s && typeof s === "string" && s.length >= 3) {
      str = str.split(s).join("[redacted-secret]");
    }
  }
  return str;
}

/**
 * Append-only JSONL trace and audit logger under <profile>/oneagent/.
 * Controlled by `browser.oneagent.trace.enabled` (default true).
 */
export class TraceLogger {
  static _secretValues = new Set();

  static registerSecret(plaintext) {
    if (plaintext && typeof plaintext === "string" && plaintext.length >= 3) {
      this._secretValues.add(plaintext);
    }
  }

  static scrub(value) {
    const secrets = Array.from(this._secretValues);
    if (typeof value === "string") {
      return redact(value, secrets);
    }
    try {
      return JSON.parse(redact(value, secrets));
    } catch (e) {
      return redact(String(value), secrets);
    }
  }

  static get enabled() {
    return Services.prefs.getBoolPref("browser.oneagent.trace.enabled", true);
  }

  static async _appendLine(subPath, obj) {
    try {
      const dir = PathUtils.join(oneAgentDir(), ...(subPath.slice(0, -1)));
      await IOUtils.makeDirectory(dir, { ignoreExisting: true });
      const filePath = PathUtils.join(dir, subPath.at(-1));
      const line = redact(obj, Array.from(this._secretValues)) + "\n";
      let existing = "";
      try {
        if (await IOUtils.exists(filePath)) {
          existing = await IOUtils.readUTF8(filePath);
        }
      } catch (e) {}
      await IOUtils.writeUTF8(filePath, existing + line);
    } catch (e) {}
  }

  static async writeTrace(record) {
    if (!this.enabled) {
      return;
    }
    const day = new Date().toISOString().slice(0, 10);
    await this._appendLine(["traces", `trace-${day}.jsonl`], {
      ts: new Date().toISOString(),
      ...record,
    });
  }

  static async writeAudit(entry) {
    await this._appendLine(["audit.jsonl"], {
      ts: new Date().toISOString(),
      ...entry,
    });
  }
}
