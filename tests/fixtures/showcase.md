# MD Reader 设计笔记

这是一份用来检验排版效果的示例文档，混合了 **中文** 与 *English* 文字，包含 `inline_code` 这样的行内代码，以及一个指向 [Tauri 文档](https://tauri.app) 的链接。排版应该安静、留白充足，而不是到处都是边框。

## 本周待办

- 完成编辑内核的往返测试
  - 覆盖全部十一个 fixture
  - 修复 sourceMap 的 gap 处理
- 检查 `snake_case_name` 是否被误加转义
- 准备 200KB 大文件的性能数据

任务清单效果：

- [ ] 还没开始的任务
- [x] 已经完成的任务
- [ ] 另一件待办的事

## 实施步骤

1. 先用 Tauri CLI 初始化 `src-tauri`
2. 写好 Rust 端的文件命令
3. 最后接入前端界面

> 引用块应该只有左侧一条细线，文字是柔和的次级颜色，没有底色、没有厚重的边框。多看一眼就能确认这一点。

## 排期对比

| 模块 | 负责人 | 预计完成 |
|---|---|---|
| 编辑内核 | Alice | 11-25 |
| 外壳与命令 | Bob | 11-28 |
| 主题系统 | Carol | 12-02 |
| 安装包 | Dave | 12-05 |

## 代码示例

下面是 TypeScript 的实现片段：

```ts
export function mergeForSave(
  baseline: Baseline,
  markdown: string,
  eol: string,
): string {
  const next = splitBlocks(markdown)
  return baseline.normalized.blocks
    .map((b, i) => pickBlock(b, next.blocks[i], eol))
    .join('')
}
```

以及一段简短的命令行：

```bash
cargo test --release
bun run test:browser
```

### 细节补充

三级标题的字号应该明显小于二级，但仍然清晰。这一段正文用来观察行高与段间距是否合适，中文和 English 混排时基线是否对齐。

---

最后一行是一条水平分割线之上的收尾段落，用来检查分割线的间距与文档结尾的留白是否足够。
