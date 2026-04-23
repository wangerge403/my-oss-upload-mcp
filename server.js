#!/usr/bin/env node

/**
 * my-oss-upload-mcp Server
 *
 * 一个轻量的阿里云 OSS 图片上传 MCP Server
 * 原生实现 MCP 协议（JSON-RPC over stdin/stdout），零依赖，Node 16+ 可用
 *
 * 适用场景：
 *   后台管理系统通过 STS 临时凭证直传阿里云 OSS，上传后调用后台接口注册文件信息。
 *   本工具自动从后台页面解析 STS 凭证，完成上传和注册，返回 CDN 链接。
 *
 * 提供工具：
 *   - upload_image: 上传单个本地图片，返回 CDN 链接
 *   - batch_upload: 批量上传目录下所有图片
 *   - list_uploads: 查看后台最近上传的文件列表
 *
 * 环境变量（通过 MCP 配置传入）：
 *   ADMIN_COOKIE     - 后台登录 cookie（必填）
 *   ADMIN_PAGE_URL   - 后台文件管理页面 URL，用于解析 STS 凭证（必填）
 *   REGISTER_URL     - 上传后注册文件的接口 URL（必填）
 *   CDN_PREFIX       - CDN 链接前缀（必填）
 *   OSS_ENDPOINT     - 阿里云 OSS Endpoint（必填）
 *   OSS_BUCKET       - OSS Bucket 名称（必填）
 *   OSS_PATH_PREFIX  - OSS 文件路径前缀，默认 "attach"
 */

const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');
const crypto = require('crypto');

// ============ 从环境变量读取配置 ============
const COOKIE = process.env.ADMIN_COOKIE || '';
const ADMIN_URL = process.env.ADMIN_PAGE_URL || '';
const EDIT_URL = process.env.REGISTER_URL || '';
const CDN_PREFIX = process.env.CDN_PREFIX || '';
const OSS_ENDPOINT = process.env.OSS_ENDPOINT || '';
const OSS_BUCKET = process.env.OSS_BUCKET || '';
const OSS_PATH_PREFIX = process.env.OSS_PATH_PREFIX || 'attach';

const SUPPORTED_EXTS = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.bmp', '.ico'];
const MIME_TYPES = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
};

// 凭证缓存
let credentialsCache = null;

// ============ 启动校验 ============
function validateConfig() {
  const required = {
    ADMIN_COOKIE: COOKIE,
    ADMIN_PAGE_URL: ADMIN_URL,
    REGISTER_URL: EDIT_URL,
    CDN_PREFIX: CDN_PREFIX,
    OSS_ENDPOINT: OSS_ENDPOINT,
    OSS_BUCKET: OSS_BUCKET,
  };
  const missing = Object.entries(required).filter(([, v]) => !v).map(([k]) => k);
  if (missing.length > 0) {
    process.stderr.write(`[my-oss-upload-mcp] 缺少必填环境变量: ${missing.join(', ')}\n`);
    process.stderr.write(`请在 MCP 配置的 env 中补充以上变量。\n`);
  }
}

// ============ HTTP 工具 ============

function request(url, options = {}) {
  return new Promise((resolve, reject) => {
    const urlObj = new URL(url);
    const mod = urlObj.protocol === 'https:' ? https : http;
    const req = mod.request(url, {
      method: options.method || 'GET',
      headers: options.headers || {},
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const body = Buffer.concat(chunks);
        resolve({ status: res.statusCode, headers: res.headers, body });
      });
    });
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

// ============ OSS 上传核心逻辑 ============

function parseCredentials(html) {
  const patterns = {
    AccessKeyId: /AccessKeyId\s*[=:]\s*['"`]([^'"`]+)['"`]/,
    AccessKeySecret: /AccessKeySecret\s*[=:]\s*['"`]([^'"`]+)['"`]/,
    SecurityToken: /SecurityToken\s*[=:]\s*['"`]([^'"`]+)['"`]/,
  };
  const result = {};
  for (const [key, regex] of Object.entries(patterns)) {
    const match = html.match(regex);
    if (!match) throw new Error(`无法解析 ${key}，cookie 可能已过期，请重新登录后台并更新 ADMIN_COOKIE`);
    result[key] = match[1];
  }
  return result;
}

async function getCredentials() {
  if (credentialsCache) return credentialsCache;
  if (!COOKIE) throw new Error('未配置 ADMIN_COOKIE 环境变量');
  if (!ADMIN_URL) throw new Error('未配置 ADMIN_PAGE_URL 环境变量');
  const res = await request(ADMIN_URL, { headers: { Cookie: COOKIE } });
  if (res.status !== 200) throw new Error(`请求后台失败(${res.status})，请检查 cookie 是否有效`);
  credentialsCache = parseCredentials(res.body.toString('utf-8'));
  return credentialsCache;
}

function clearCredentialsCache() {
  credentialsCache = null;
}

function generateOssKey(filePath) {
  const ext = path.extname(filePath);
  return `${OSS_PATH_PREFIX}/file${Date.now()}${ext}`;
}

async function uploadToOss(filePath, ossKey, credentials) {
  const fileBuffer = fs.readFileSync(filePath);
  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  const url = `${OSS_ENDPOINT}/${ossKey}`;
  const date = new Date().toUTCString();
  const stringToSign = `PUT\n\n${contentType}\n${date}\nx-oss-security-token:${credentials.SecurityToken}\n/${OSS_BUCKET}/${ossKey}`;
  const signature = crypto.createHmac('sha1', credentials.AccessKeySecret).update(stringToSign).digest('base64');
  const authorization = `OSS ${credentials.AccessKeyId}:${signature}`;

  const res = await request(url, {
    method: 'PUT',
    headers: {
      'Content-Type': contentType,
      'Date': date,
      'Authorization': authorization,
      'x-oss-security-token': credentials.SecurityToken,
      'Content-Length': fileBuffer.length,
    },
    body: fileBuffer,
  });

  if (res.status !== 200) {
    clearCredentialsCache();
    throw new Error(`OSS 上传失败(${res.status}): ${res.body.toString().slice(0, 200)}`);
  }
  return ossKey;
}

async function registerFile(ossKey, fileSize, remarks) {
  if (!EDIT_URL) throw new Error('未配置 REGISTER_URL 环境变量');
  const formData = `url=${encodeURIComponent(ossKey)}&size=${fileSize}&time=${Date.now()}&remarks=${encodeURIComponent(remarks)}`;
  const res = await request(EDIT_URL, {
    method: 'POST',
    headers: {
      Cookie: COOKIE,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: formData,
  });
  if (res.status !== 200) throw new Error(`注册文件失败(${res.status})`);
  const bodyStr = res.body.toString();
  try {
    const body = JSON.parse(bodyStr);
    if (body.error) throw new Error(`注册失败: ${body.error}`);
  } catch (e) {
    if (res.status !== 200) throw e;
  }
  return `${CDN_PREFIX}${ossKey}`;
}

async function uploadSingleFile(filePath) {
  const absPath = path.resolve(filePath);
  if (!fs.existsSync(absPath)) throw new Error(`文件不存在: ${absPath}`);
  const ext = path.extname(absPath).toLowerCase();
  if (!SUPPORTED_EXTS.includes(ext)) throw new Error(`不支持的文件格式: ${ext}，支持: ${SUPPORTED_EXTS.join(', ')}`);

  const credentials = await getCredentials();
  const ossKey = generateOssKey(absPath);
  const fileSize = fs.statSync(absPath).size;
  const remarks = path.basename(absPath, path.extname(absPath));

  await uploadToOss(absPath, ossKey, credentials);
  const cdnUrl = await registerFile(ossKey, fileSize, remarks);
  return { fileName: path.basename(absPath), cdnUrl, ossKey, fileSize };
}

async function batchUploadDir(dirPath) {
  const absDir = path.resolve(dirPath);
  if (!fs.existsSync(absDir)) throw new Error(`目录不存在: ${absDir}`);
  if (!fs.statSync(absDir).isDirectory()) throw new Error(`不是目录: ${absDir}`);

  const files = fs.readdirSync(absDir)
    .filter(f => SUPPORTED_EXTS.includes(path.extname(f).toLowerCase()))
    .map(f => path.join(absDir, f));

  if (files.length === 0) return { results: [], message: '目录下没有支持的图片文件' };

  const credentials = await getCredentials();
  const results = [];
  for (const file of files) {
    try {
      const ossKey = generateOssKey(file);
      const fileSize = fs.statSync(file).size;
      const remarks = path.basename(file, path.extname(file));
      await uploadToOss(file, ossKey, credentials);
      const cdnUrl = await registerFile(ossKey, fileSize, remarks);
      results.push({ fileName: path.basename(file), cdnUrl, success: true });
    } catch (err) {
      results.push({ fileName: path.basename(file), error: err.message, success: false });
    }
  }
  return { results, total: files.length, success: results.filter(r => r.success).length };
}

async function listUploads(page, limit) {
  if (!COOKIE) throw new Error('未配置 ADMIN_COOKIE 环境变量');
  if (!ADMIN_URL) throw new Error('未配置 ADMIN_PAGE_URL 环境变量');
  const res = await request(ADMIN_URL, {
    method: 'POST',
    headers: {
      Cookie: COOKIE,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: `page=${page}&limit=${limit}`,
  });
  if (res.status !== 200) throw new Error(`请求失败(${res.status})`);
  const data = JSON.parse(res.body.toString());
  return data;
}

// ============ MCP 协议实现 ============

const SERVER_INFO = {
  name: 'my-oss-upload-mcp',
  version: '1.0.0',
};

const TOOLS = [
  {
    name: 'upload_image',
    description: '上传单个本地图片到阿里云 OSS，返回 CDN 链接。支持 png/jpg/jpeg/gif/webp/svg/bmp/ico 格式。',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: {
          type: 'string',
          description: '本地图片文件的绝对路径或相对路径',
        },
      },
      required: ['file_path'],
    },
  },
  {
    name: 'batch_upload',
    description: '批量上传指定目录下的所有图片到阿里云 OSS，返回所有 CDN 链接。',
    inputSchema: {
      type: 'object',
      properties: {
        dir_path: {
          type: 'string',
          description: '包含图片的本地目录路径',
        },
      },
      required: ['dir_path'],
    },
  },
  {
    name: 'list_uploads',
    description: '查看后台最近上传的文件列表。',
    inputSchema: {
      type: 'object',
      properties: {
        page: { type: 'number', description: '页码，默认 1', default: 1 },
        limit: { type: 'number', description: '每页数量，默认 10', default: 10 },
      },
    },
  },
];

// JSON-RPC 响应构造
function jsonrpcResponse(id, result) {
  return JSON.stringify({ jsonrpc: '2.0', id, result });
}

function jsonrpcError(id, code, message) {
  return JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } });
}

// 处理 MCP 请求
async function handleRequest(msg) {
  const { id, method, params } = msg;

  switch (method) {
    case 'initialize':
      return jsonrpcResponse(id, {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      });

    case 'notifications/initialized':
      return null;

    case 'tools/list':
      return jsonrpcResponse(id, { tools: TOOLS });

    case 'tools/call': {
      const { name, arguments: args } = params;
      try {
        let result;
        switch (name) {
          case 'upload_image': {
            const data = await uploadSingleFile(args.file_path);
            result = `上传成功\n文件: ${data.fileName}\n大小: ${(data.fileSize / 1024).toFixed(1)}KB\nCDN链接: ${data.cdnUrl}`;
            break;
          }
          case 'batch_upload': {
            const data = await batchUploadDir(args.dir_path);
            if (data.message) {
              result = data.message;
            } else {
              const lines = data.results.map(r =>
                r.success ? `✅ ${r.fileName} → ${r.cdnUrl}` : `❌ ${r.fileName}: ${r.error}`
              );
              result = `批量上传完成 (${data.success}/${data.total})\n${lines.join('\n')}`;
            }
            break;
          }
          case 'list_uploads': {
            const page = (args && args.page) || 1;
            const limit = (args && args.limit) || 10;
            const data = await listUploads(page, limit);
            if (data.data && Array.isArray(data.data)) {
              const lines = data.data.map(item =>
                `${CDN_PREFIX}${item.url}  (${item.remarks || '无备注'}, ${item.time || ''})`
              );
              result = `文件列表 (第${page}页)\n${lines.join('\n')}`;
            } else {
              result = JSON.stringify(data, null, 2);
            }
            break;
          }
          default:
            return jsonrpcError(id, -32601, `未知工具: ${name}`);
        }
        return jsonrpcResponse(id, {
          content: [{ type: 'text', text: result }],
        });
      } catch (err) {
        return jsonrpcResponse(id, {
          content: [{ type: 'text', text: `错误: ${err.message}` }],
          isError: true,
        });
      }
    }

    case 'ping':
      return jsonrpcResponse(id, {});

    default:
      if (method && method.startsWith('notifications/')) return null;
      return jsonrpcError(id, -32601, `未知方法: ${method}`);
  }
}

// ============ stdin/stdout 传输层 ============

validateConfig();

let buffer = '';

process.stdin.setEncoding('utf-8');
process.stdin.on('data', async (chunk) => {
  buffer += chunk;

  let newlineIndex;
  while ((newlineIndex = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, newlineIndex).trim();
    buffer = buffer.slice(newlineIndex + 1);

    if (!line) continue;

    try {
      const msg = JSON.parse(line);
      const response = await handleRequest(msg);
      if (response) {
        process.stdout.write(response + '\n');
      }
    } catch (err) {
      const errResp = jsonrpcError(null, -32700, `JSON 解析错误: ${err.message}`);
      process.stdout.write(errResp + '\n');
    }
  }
});

process.stdin.on('end', () => process.exit(0));

process.on('uncaughtException', (err) => {
  process.stderr.write(`[my-oss-upload-mcp] 未捕获异常: ${err.message}\n`);
});
