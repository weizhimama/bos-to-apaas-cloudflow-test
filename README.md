# BOS 到 APaaS 的 CloudFlow OpenAPI 迁移复现工程

本项目是《百度企业网盘：BOS 文件迁移至 aPaaS 接口全流程说明》的配套复现工程，用于通过 CloudFlow OpenAPI 将 BOS bucket 指定前缀下的文件迁移到百度企业网盘 aPaaS 目录，并在任务完成后校验 aPaaS 目标文件是否存在。

完整接口背景、字段含义、BCE 签名、RSA 加密和排查建议以那份流程说明为准；本仓库提供一套可以直接运行的 Node.js 复现脚本。

## 迁移方向

```text
BOS source: <bucket>/back-apaas/
APaaS target: /test/
```

路径映射规则：

```text
back-apaas/a.txt -> /test/back-apaas/a.txt
```

BOS 是源端，`BOS_AK` / `BOS_SK` 会经 RSA 加密后写入 `sourceConfig.ak/sk`；aPaaS 是目标端，使用 `APAAS_APP_ID + APAAS_SPACE_TOKEN` 写入 `destinationConfig.appID/spaceToken`。

## 运行前准备

先复制环境模板：

```bash
cp .env.example .env
```

然后在本地 `.env` 中至少填写这些字段，`BOS_BUCKET` 和 `APAAS_APP_ID` 也要替换成自己的值，不能留成模板占位符：

```bash
CLOUDFLOW_AK=<自己的 CloudFlow AK>
CLOUDFLOW_SK=<自己的 CloudFlow SK>
BOS_BUCKET=<自己的 BOS bucket>
BOS_AK=<源 bucket 读取 AK>
BOS_SK=<源 bucket 读取 SK>
APAAS_APP_ID=<自己的 aPaaS appID>
APAAS_SPACE_TOKEN=<自己的 spaceToken>
```

常用迁移参数：

```bash
MIGRATION_TASK_NAME=example-bos-to-apaas
BOS_SOURCE_PREFIX=back-apaas/
APAAS_DEST_PREFIX=/test/
STRATEGY=FORCE_OVERWRITE
```

多个 BOS 源前缀可以改用：

```bash
BOS_SOURCE_PREFIXES=dir1/,dir2/
```

## 执行方式

```bash
cd bos-to-apaas-cloudflow-test
npm run doctor
npm run dry-run
npm run migration
```

命令说明：

- `npm run doctor`：检查 BOS 源对象列举、CloudFlow 鉴权和 aPaaS 目标目录访问，并打印脱敏 payload 预览；
- `npm run dry-run`：只构造迁移请求体，不创建 CloudFlow 任务；
- `npm run migration`：执行 BOS 列举、创建任务、轮询任务、查询结果、aPaaS 目标校验并生成报告。

如果已经创建了任务，只想继续轮询和查询：

```bash
npm run resume -- <TASK_ID>
```

如果本地 BOS 源列表临时无法列举，但仍要提交 CloudFlow 任务：

```bash
npm run migration -- --skip-source-list
```

复现时更建议先解决 BOS 列举问题，再执行完整迁移；否则目标目录校验会因为缺少源文件基线而被跳过。

## 请求体方向

脚本生成的核心请求体方向如下：

```json
{
  "sourceConfig": {
    "provider": "BOS",
    "endpoint": "http://bj.bcebos.com",
    "bucket": "<BOS_BUCKET>",
    "ak": "<RSA_BASE64_BOS_AK>",
    "sk": "<RSA_BASE64_BOS_SK>",
    "prefixes": ["back-apaas/"]
  },
  "destinationConfig": {
    "provider": "APAAS",
    "endpoint": "https://pan.baidu.com",
    "appID": "<APAAS_APP_ID>",
    "spaceToken": "<APAAS_SPACE_TOKEN>",
    "prefix": "/test/",
    "region": "bj"
  },
  "strategy": "FORCE_OVERWRITE",
  "migrationType": {
    "type": "STOCK"
  },
  "migrationMode": "FULLY_MANAGED",
  "qps": 2000,
  "validationMethodConfig": {
    "enableCRC64ECMAValidation": true,
    "enableMD5Validation": false
  }
}
```

`scheduleStartTime` 会由脚本运行时自动生成，不需要手动填写。

`VALIDATION_METHOD_CONFIG` 可以整体覆盖 `ENABLE_CRC64_ECMA_VALIDATION` 和 `ENABLE_MD5_VALIDATION`，但普通复现直接使用 `.env.example` 里的两个开关即可。

## 成功标准

一次完整复现应同时满足：

- BOS 源对象列举成功；
- CloudFlow 创建任务返回 `taskId`；
- 任务最终状态为 `FINISHED`；
- `migrationResult.failedCount = 0`；
- aPaaS 目标目录校验 `missingCount = 0`。

成功输出通常包含：

```text
[CloudFlow] <taskId> FINISHED files <n>/<n> failed=0
[APaaS] Present <n>/<n>; missing=0
[Result] Migration flow succeeded and expected APaaS objects are present.
```

每次执行后会在 `reports/migration-*.json` 生成一份脱敏迁移报告。该目录属于本地运行产物，已被 `.gitignore` 忽略，不建议上传 GitHub。

## 共享前检查

如果你只是下载本项目来复现迁移，通常不需要执行这一节。若要把自己的复现版本再次分享给别人或推送到 GitHub，建议先做下面的检查。

```bash
# 检查待提交文件名，确保没有 .env
git status --short

# 只检查被 Git 跟踪的环境模板相关文件名，不输出凭据内容
git ls-files | grep -E '(^|/)\.env($|\.)'

# 确认模板可以提交
test -f .env.example
```

如需顺手确认忽略规则是否生效，可以再看一眼：

```bash
git status --short --ignored
```

发布前至少确认：

- `.env` 不在 Git 暂存区和提交历史中；
- `reports/`、本地迁移日志和临时输出未提交；
- README 和流程说明中的 taskId、bucket、文件名、数量均已脱敏或仅作为示例；
- `.env.example` 只保留字段模板和非敏感默认值；
- 代码中没有硬编码真实 AK、SK、spaceToken 或 Authorization；
- GitHub 项目说明明确要求使用者复制 `.env.example` 作为本地 `.env`。
