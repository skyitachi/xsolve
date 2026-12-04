// 最近上传文档的元信息（进程内，仅用于诊断）
//
// 背景：文档识别只能看到「解析后的文本」，看不到原始文件。当解析没覆盖全部页面时
// （扫描件/加密/异常 PDF），模型只会拿到一两道题，前端表现成「明明 15 题的卷子只认出 1 道」，
// 且没有任何线索可查。这里记下上传时的大小与文件名，识别时对比文本量，就能给出可操作的提示。
//
// 只存内存、有上限、进程重启即失效 —— 它只是诊断缓存，不是业务数据。

const MAX_ENTRIES = 200;
const map = new Map();

/** @param {string} fileId @param {{ bytes?: number, filename?: string, purpose?: string }} info */
export function rememberFile(fileId, info = {}) {
  if (!fileId) return;
  map.set(fileId, { ...info, at: Date.now() });
  while (map.size > MAX_ENTRIES) {
    const oldest = map.keys().next().value;
    map.delete(oldest);
  }
}

/** @returns {{ bytes?: number, filename?: string, purpose?: string } | null} */
export function getFileInfo(fileId) {
  return map.get(fileId) || null;
}
