/**
 * Cheap binary-file detection shared by the context retriever and the read_file
 * tool. `fs:readFile` decodes text; handing it a PNG/APK yields a screen of
 * U+FFFD, burns the context budget and (for large files) blocks the main
 * process while it decodes hundreds of megabytes.
 */

/** 二进制后缀：文件名命中时先按后缀拦掉。 */
export const BINARY_FILE_RE = /\.(png|jpe?g|gif|webp|bmp|ico|tiff?|psd|ai|sketch|fig|heic|avif|pdf|zip|gz|tgz|bz2|xz|7z|rar|jar|apk|aar|dex|so|dll|dylib|exe|bin|dat|db|sqlite3?|mp3|mp4|m4a|wav|ogg|flac|webm|mov|avi|mkv|ttf|otf|woff2?|eot|class|o|a|lib|pdb|wasm|docx?|xlsx?|pptx?)$/i

/** 对「已经按文本解码」的内容做廉价二进制判定：非法 UTF-8 会变成 U+FFFD，
 *  真实字节则是 NUL / 控制字符。正常源码里这两类字符几乎不会成片出现。 */
export function looksBinaryText(text: string): boolean {
  const sample = text.slice(0, 4000)
  if (!sample) return false
  if (sample.includes('\u0000')) return true
  let suspicious = 0
  for (let i = 0; i < sample.length; i++) {
    const code = sample.charCodeAt(i)
    if (code === 0xfffd || code < 9 || (code > 13 && code < 32)) suspicious++
  }
  return suspicious / sample.length > 0.02
}
