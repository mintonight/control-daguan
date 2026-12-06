# Repository Rules

## 自动提交与推送

- 完成代码、题库数据或题解配图修改，并通过对应的本地构建与校验后，**直接提交并推送到 `origin/main`**，无需再询问是否 push（除非用户明确要求先预览、先确认或暂不推送）。
- 提交前必须确认：
  1. 修改 `data-src/` 后已运行 `python tools/build_data.py`；
  2. 修改 `public/` 后已运行 `python tools/build_precache.py`；
  3. 相关单元测试与内容/页面校验已通过；
  4. 仅暂存本次任务相关改动，不提交 `.gitignore` 忽略的本地产物。
- 在 Windows PowerShell 环境中提交中文 commit message 时，先写入 UTF-8 文本文件再通过 `git commit -F` 提交，避免编码乱码。
- 推送后附上提交哈希、变更文件链接及 GitHub Actions 部署链接（如已触发）。
