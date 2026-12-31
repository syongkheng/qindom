/** A line of a stack trace: "    at fn (file:line:column)". */
export const STACK_FRAME = /^\s+at /;
/** Installed packages and Node's own internals. */
const LIBRARY_FRAME = /^\s+at (?:.*[\\/]node_modules[\\/]|(?:.*[( ])?node:)/;

/**
 * For printing: each run of stack frames keeps only our own, then says how many were hidden. A run with
 * none of ours is kept whole, so a stack never disappears.
 */
export function hideLibraryFrames(text: string): string {
  const lines: string[] = [];
  let frames: string[] = [];
  const flush = () => {
    const own = frames.filter((frame) => !LIBRARY_FRAME.test(frame));
    const hidden = frames.length - own.length;
    if (own.length === 0 || hidden === 0) lines.push(...frames);
    else lines.push(...own, `    (${hidden} library ${hidden === 1 ? "frame" : "frames"} hidden)`);
    frames = [];
  };
  for (const line of text.split("\n")) {
    if (STACK_FRAME.test(line)) frames.push(line);
    else {
      flush();
      lines.push(line);
    }
  }
  flush();
  return lines.join("\n");
}
