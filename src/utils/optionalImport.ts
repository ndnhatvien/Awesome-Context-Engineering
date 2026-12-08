/**
 * 运行时动态加载仅本地模式使用的重型可选模块（如 @lancedb/lancedb、@huggingface/transformers）。
 *
 * 通过参数化模块名调用原生 import()，避免 Vercel Serverless 构建期的静态文件追踪 (@vercel/nft)
 * 将数百 MB 的本地向量库与 ONNX 原生二进制打入无状态云端函数包（250 MB 上限）；
 * 在本地 CLI、MCP stdio、HTTP Server、Docker 与测试环境中行为与直接动态导入一致。
 */
export async function importLocalOnlyModule<T>(
  moduleSpecifier: string,
  serverlessHint: string,
): Promise<T> {
  try {
    return (await import(moduleSpecifier)) as T;
  } catch (err) {
    const code = (err as { code?: string })?.code;
    if (code === 'ERR_MODULE_NOT_FOUND' || code === 'MODULE_NOT_FOUND') {
      throw new Error(
        `Optional local runtime module "${moduleSpecifier}" is not available (${serverlessHint}).`,
        { cause: err },
      );
    }
    throw err;
  }
}
