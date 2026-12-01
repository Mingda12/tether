import fs from "node:fs";
import path from "node:path";

export type Level = "debug" | "info" | "warn" | "error";
const ORDER: Record<Level, number> = { debug: 0, info: 1, warn: 2, error: 3 };

export class Logger {
  private file: string | null = null;
  /** Lines kept in memory too (tests). */
  memory: string[] | null = null;
  level: Level;
  private echo: boolean;
  constructor(level: Level = "info", echo = true) {
    this.level = level;
    this.echo = echo;
  }

  /** Rotation: past `maxBytes` the file becomes <file>.1 (the previous .1 is dropped), so two files at most. */
  maxBytes = 1024 * 1024;
  private written = 0;

  toFile(file: string): void {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    this.file = file;
    try {
      this.written = fs.statSync(file).size;
    } catch {
      this.written = 0;
    }
  }

  private rotate(): void {
    if (!this.file) return;
    try {
      fs.rmSync(this.file + ".1", { force: true });
      fs.renameSync(this.file, this.file + ".1");
    } catch {}
    this.written = 0;
  }

  quiet(): this {
    this.echo = false;
    return this;
  }

  write(level: Level, message: string): void {
    if (ORDER[level] < ORDER[this.level]) return;
    const line = `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} ${message}`;
    this.memory?.push(line);
    if (this.echo) (level === "error" || level === "warn" ? console.error : console.log)(line);
    if (this.file) {
      if (this.written >= this.maxBytes) this.rotate();
      try {
        fs.appendFileSync(this.file, line + "\n");
        this.written += Buffer.byteLength(line) + 1;
      } catch {}
    }
  }

  debug(m: string) { this.write("debug", m); }
  info(m: string) { this.write("info", m); }
  warn(m: string) { this.write("warn", m); }
  error(m: string) { this.write("error", m); }
}
