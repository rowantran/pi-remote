// @ts-expect-error path-browserify has no type declarations.
import browserPath from 'path-browserify';

/**
 * path-browserify with a `win32` object. path-browserify sets `win32` to null, but Pi 1.10.0's
 * utils/shell.js calls `win32.join` when it loads. That value is used only to find shells on
 * Windows, which the browser never does, so POSIX behavior is enough.
 */
const path = { ...browserPath, posix: browserPath, win32: browserPath };

export default path;
export const {
  resolve, normalize, isAbsolute, join, relative, dirname, basename, extname, format, parse, sep, delimiter, posix, win32,
} = path;
