# .neon-aap 包签名机制（Ed25519 信任链）

> 设计参照 fnos-dashboard 的 ndash 签名方案；算法 Ed25519（RFC 8032），
> 服务端验证用 Node 内置 crypto（`apps/server/src/lib/signing.ts`），
> 签名/验签工具为 `packages/aap-sdk/sign-aap.mjs`（Node ≥ 22，无第三方依赖）。

## 一、解决什么问题

签名只防两件事：**篡改**（包内容与签名不符）与**冒名**（伪造官方发布者）。
它证明「包出自该私钥持有者」，不背书包的行为安全——第三方包的行为风险
仍由审核流（G3）与沙箱边界（G2）兜底。

## 二、包结构

```
pkg.neon-aap（ZIP）
├── manifest.json      必需
├── index.html / mod.py …
└── signature.json     可选（sign 子命令生成/覆盖）
```

`signature.json`：

```json
{
  "alg": "ed25519",
  "payload_sha256": "<规范化摘要 hex>",
  "signature": "<base64 的 64 字节签名>",
  "signer": {
    "id": "署名",
    "key_id": "SHA256:<sha256(public_key) 前 16 字节 hex>",
    "public_key": "<base64 的 32 字节 Ed25519 公钥>"
  }
}
```

**规范化摘要**：对包内除 `signature.json` 外的全部条目，按「条目文件名
UTF-8 字节序」排序，逐项计算 `name_utf8 + 0x00 + sha256(content)` 并拼接，
最终 `sha256` 取 hex。与 zip 时间戳、压缩参数、条目物理顺序无关——内容
一致则摘要一致。

## 三、操作

```bash
# 生成密钥对（仅需一次；私钥 0600，妥善保管，勿提交仓库）
node packages/aap-sdk/sign-aap.mjs keygen -o mykey.secret

# 打包后签名（会覆盖包内 signature.json）
node packages/aap-sdk/sign-aap.mjs sign dist/demo.neon-aap --key mykey.secret --signer your-name

# 发行前自检（只验完整性；「可信」由平台信任列表判定）
node packages/aap-sdk/sign-aap.mjs verify dist/demo.neon-aap
```

⚠️ 修改包内容后必须**重新签名**，否则平台判定 `invalid` 拒绝上传。

## 四、平台侧验证（四态）

| 状态 | 含义 | 平台行为 |
|---|---|---|
| `verified` | 签名有效 + key_id 命中信任列表 | 记录状态；**免审**（上传即 approved，submit-review 自动通过） |
| `untrusted` | 签名有效，但签名者不在信任列表 | 记录状态；照常走审核 |
| `unsigned` | 包内无 signature.json | 与旧版行为一致 |
| `invalid` | 签名/摘要不符（篡改、字段损坏） | **硬拒上传**（`PACKAGE_TAMPERED`） |

状态落 `apps.signature_status`（命中信任公钥时同时落 `apps.signature_key_id` 与 `app_releases.signature_key_id`），可在「我的应用」「管理端应用管理/审核列表」透出。

## 五、信任列表管理与直连网络双锁授权

- 表 `trusted_signing_keys`（`key_id` 唯一；`builtin` 标记内置不可删；`allow_direct_net` 布尔值标记该签名者是否具备「可被管理员授予单应用直连网络白名单」的信任资格，普通新增公钥默认 `false`，内置官方公钥默认 `true`）
- 管理 API（管理员，同步提供「管理后台 → 安全 → 可信包签名公钥」UI）：
  - `GET /api/admin/signing-keys`
  - `POST /api/admin/signing-keys` `{ name, publicKey, allowDirectNet? }`（base64 32 字节）
  - `PUT /api/admin/signing-keys/:id` `{ allowDirectNet }`（切换直连授权资格，立刻重启所有 persistent 沙箱使策略生效）
  - `DELETE /api/admin/signing-keys/:id`（builtin 拒绝；吊销时立刻重启所有 persistent 沙箱撤销直连权限）
- **内置官方公钥**：部署时设环境变量
  `AAP_OFFICIAL_SIGN_PUBKEY=<base64 公钥>`（可选 `AAP_OFFICIAL_SIGNER_NAME`），
  启动时自动种入并标记 builtin（`allow_direct_net = true`）——官方包开箱免审且可配合直连白名单授权
- **双锁直连网络授权（用于内网桥接类可信 persistent 包）**：
  - 沙箱 `runner.py` 拦截全部 `connect` / `connect_ex` / `sendto` / `sendmsg` 并无条件拒绝 Unix socket；
  - 若可信应用确需直连本机/内网端口（例如 TCP/WebSocket 反代桥接，走 HTTP egress 代理无法承载原始 WS），管理员可在「管理后台 → 应用管理 → 编辑」配置单应用 `sandboxDirectNet` 白名单（`host:port` / `host:*` / `[ipv6]:port` / `*`），默认强制开启 `sandboxDirectNetRequireSig = true`；
  - **运行时实时复验边界**：每次启动该应用沙箱前，平台在宿主机侧调用 `verifyDirectorySignature(currentCodeDir)`（自动排除运行期生成的 `.deps/` 与 `__pycache__/`）对磁盘真实代码目录重新验签，且复核签名 `key_id` 仍在信任列表中并已开启 `allowDirectNet`，两道锁同时满足才由平台注入保留环境变量 `AAP_DIRECT_NET_ALLOW`（包内 `manifest.env` 禁止声明 `AAP_*`）；文件被篡改、公钥被吊销或关闭资格时立即阻断。文件系统仍全程处于 `bwrap` 硬隔离之下。
