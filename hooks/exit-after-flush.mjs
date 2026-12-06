/**
 * Exit only once stdout has been handed to the OS.
 *
 * On macOS (and other non-Linux POSIX) Node writes to a PIPE asynchronously: what the kernel does not accept at
 * once is queued in the process, and `process.exit()` throws the queue away. A hook whose reply outgrows the pipe
 * buffer (8 KB on a fresh macOS pipe) then hands its host cut-off JSON, which the host drops as no decision. Linux and
 * Windows pipes are synchronous, which is why only macOS CI ever saw it.
 *
 * Every hook that writes to stdout ends with this instead of `process.exit`. It RETURNS before the exit happens, so a
 * caller must not run code after it (`return exitAfterFlush()` inside a function).
 */
export function exitAfterFlush(code = 0) {
  process.exitCode = code;
  try {
    // Write callbacks run in order, so this one fires after every earlier chunk has been flushed (or failed).
    process.stdout.write("", () => process.exit(code));
  } catch {
    process.exit(code);
  }
}
