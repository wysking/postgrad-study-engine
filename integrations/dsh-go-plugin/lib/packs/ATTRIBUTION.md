# 开源词库来源说明（Attribution）

本目录下的去重压缩词书（`vocab_core.json.gz` + `syllabi.json.gz`）整合自以下来源：

- **ECDICT** (`https://github.com/skywind3000/ECDICT`)
  - 许可证：MIT License
  - 提供内容：四级（`cet4`）、六级（`cet6`）、考研（`ky`）、雅思（`ielts`）、托福（`toefl`）考纲标签、高频词序、音标与基础中文释义。
- **全量精修助记钩子（11,476 唯一词，100% 覆盖）**
  - 原有手工精修的 1,934 词核心钩子已 100% 保留并优先排在对应词书前列；其余 9,542 词均已补全并通过 `lintMnemonic` 质量校验（12–38 字、禁词性水词与模板废话、强制拼写/词根/谐音/近形对比锚点）。
