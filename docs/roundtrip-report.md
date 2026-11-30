# 往返验证报告（Task 3 Step 4）

日期：2026-11-28 · 环境：Chromium 159（Playwright 1.65.1 无头）、@milkdown/crepe 7.23.0、vitest 5.1.1
测试：`tests/roundtrip.browser.test.ts`，逐条执行计划中通过线 1–3 的断言，未放宽。

## 总览

| 样例 | 基线对齐 | 不编辑逐字节 | 顶层 PM 节点数 | 逐段编辑通过 | 跳过（无文字） | 失败 |
|---|---|---|---|---|---|---|
| cjk.md | ✅ | ✅ | 6 | 5 | 1（尾部空段落） | 0 |
| code.md | ✅ | ✅ | 6 | 5 | 1（尾部空段落） | 0 |
| crlf.md | ✅ | ✅（CRLF 保留） | 4 | 4 | 0 | 0 |
| footnotes.md | ✅ | ✅ | 5 | 5 | 0 | 0 |
| frontmatter.md | ✅ | ✅ | 2 | 2 | 0 | 0 |
| html.md | ✅ | ✅ | 5 | 2 | 3（HTML 块无文字位置） | 0 |
| imports.md | ✅ | ✅ | 6 | 5 | 1（尾部空段落） | 0 |
| lists.md | ✅ | ✅ | 10 | 9 | 1（尾部空段落） | 0 |
| table.md | ✅ | ✅ | 3 | 3 | 0 | 0 |
| local/AGENTS.md | ✅ | ✅ | 14 | 13 | 1（尾部空段落） | 0 |
| local/CLAUDE.md | ✅ | ✅ | 6 | 5 | 1（尾部空段落） | 0 |

**结论：全部样例通过对齐基线、不编辑逐字节不变、逐段编辑三项通过线。无失败块。**

## 逐样例说明

- **跳过项**：均为「无文字位置」的顶层节点，按计划跳过 —— 多数是 Milkdown `trailing` 插件在文档末尾自动追加的空段落（合成节点，不属于源文件内容）；html.md 中 3 个跳过项是 HTML 注释块与 `<div>` 块，它们映射为不含文字节点的段落。
- **footnotes.md**：`[^1]` 引用与 `[^1]:` 定义在内核输出里保持原样（两条相邻的定义之间会多出一个空行，不编辑时按原文写回），对齐与逐字节合并均通过，逐段编辑也通过。
- **imports.md**：内核序列化对 `@~/...` 行产生一个 `\~` 转义（`@\~/.kimi-code/AGENTS.md`），对 `snake_case_name` 等词内下划线**没有**加 `\_` 转义。不编辑时合并回原文逐字节不变；编辑相关段落时 `relaxEscapes` 能去掉 `\~`，未动文字逐字符不变（断言含反斜杠不增加，全部通过）。
- **table.md**：序列化会重排表格列宽（`| 名称    | 类型 ...`），纯文字一致 → 对齐成功；不编辑合并写回源文件逐字节原文。
- **lists.md**：连续多个无序列表的标记被 remark 交错输出以维持块边界（`-`/`*` 交替：源里的 `+ 加号项` 被规范为 `- 加号项`）。不编辑时合并仍写回源文件原文（`+` 保留）；编辑该段则输出统一写法 `-`，属规格接受的统一化。
- **crlf.md**：CRLF 文件按 `p.eol` 合并，逐字节不变。
- **frontmatter.md**：front matter 不进内核，body 部分对齐与合并正常。

## 观察到的内核行为（供后续参考）

1. `view.updateState` 会触发 `trailing` 插件的 `appendTransaction`，在文末不是段落时自动补一个空段落 → `loadedDoc` 必须取 `updateState` 之后的 `view.state.doc`，否则 `isModified` 恒为 true。
2. PM 顶层节点数与 mdast 顶层块数不保证一致（末尾合成段落；HTML 块映射为无文字段落）。
3. 空段落序列化时不产生输出，因此尾部合成段落不影响 `getMarkdown()`。
4. `getLoadedMarkdown` 用 `serializerCtx` 对存档 doc 节点序列化，与 `getMarkdown()` 结果一致。

原始数据：`work/roundtrip-results.json`（浏览器测试由 `commands.writeFile` 写出，不入库）。
