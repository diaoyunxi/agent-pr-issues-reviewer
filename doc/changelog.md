# Changelog

All notable changes to this project will be documented in this file.

## [Unreleased]

### Added
- Code review automation agent
- PR issue tracking integration

### Fixed
- Webhook 认证绕过：伪造 `X-Gitee-Event` 可在未配置 Gitee 密钥时绕过 GitHub HMAC 校验。
  现在密钥缺失一律 fail-closed（401），平台标识头冲突返回 400，事件名按已判定平台读取。
- 补齐 Webhook 认证的全链路回归测试（签名、fail-closed、歧义头、Gitee 合法/非法 token）。

### Changed
- `openai>=3.59.0`、`openai-agents>=0.26.0` / `==0.26.0`。
