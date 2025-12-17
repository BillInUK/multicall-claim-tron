const TronWeb = require('tronweb');
require('dotenv').config();

// ===================== 1. 基础配置 =====================
const config = {
  // 波场节点
  fullNode: process.env.TRON_NETWORK === 'mainnet' 
    ? 'https://api.trongrid.io' 
    : 'https://api.shasta.trongrid.io',
  solidityNode: process.env.TRON_NETWORK === 'mainnet' 
    ? 'https://api.trongrid.io' 
    : 'https://api.shasta.trongrid.io',
  eventServer: process.env.TRON_NETWORK === 'mainnet' 
    ? 'https://api.trongrid.io' 
    : 'https://api.shasta.trongrid.io',
  relayerPrivateKey: process.env.RELAYER_PRIVATE_KEY,
  collectToAddress: process.env.COLLECT_TO_ADDRESS,
  tokenAddress: process.env.TOKEN_ADDRESS,
  multicall3Address: process.env.MULTICALL3_ADDRESS,
  // 签名有效期（毫秒）
  signatureExpireTime: Date.now() + 3600 * 1000,
  // 手续费上限（SUN，1 TRX=1e6 SUN）
  feeLimit: 50_000_000,
};

// 初始化中继节点TronWeb（代付资源）
const relayerTronWeb = new TronWeb(
  config.fullNode,
  config.solidityNode,
  config.eventServer,
  config.relayerPrivateKey
);

// ===================== 2. 核心ABI =====================
// TRC20 ABI（transferFrom核心方法）
const trc20Abi = [
  {
    "constant": false,
    "inputs": [
      { "name": "from", "type": "address" },
      { "name": "to", "type": "address" },
      { "name": "value", "type": "uint256" }
    ],
    "name": "transferFrom",
    "outputs": [{ "name": "success", "type": "bool" }],
    "type": "function"
  }
];

// 波场Multicall V3 ABI（兼容以太坊aggregate3）
const multicall3Abi = [
  {
    "inputs": [
      {
        "components": [
          { "name": "target", "type": "address" },
          { "name": "allowFailure", "type": "bool" },
          { "name": "callData", "type": "bytes" }
        ],
        "name": "calls",
        "type": "tuple[]"
      }
    ],
    "name": "aggregate3",
    "outputs": [
      {
        "components": [
          { "name": "success", "type": "bool" },
          { "name": "returnData", "type": "bytes" }
        ],
        "name": "returnData",
        "type": "tuple[]"
      }
    ],
    "payable": false,
    "stateMutability": "nonpayable",
    "type": "function"
  }
];

// ===================== 3. 构建TRC20 transferFrom调用数据 =====================
/**
 * 构建单个地址的TRC20 transferFrom调用数据（用于Multicall V3打包）
 * @param {string} fromAddress - 无Gas地址（T开头）
 * @param {string} amount - 转移数量（最小单位）
 * @returns {Promise<string>} 编码后的callData
 */
async function buildTRC20CallData(fromAddress, amount) {
  // 初始化TRC20合约实例
  const tokenContract = await relayerTronWeb.contract(trc20Abi, config.tokenAddress);
  // 编码transferFrom调用数据（Hex格式）
  const callData = await tokenContract.transferFrom(
    fromAddress,
    config.collectToAddress,
    amount
  ).encodeABI();
  return callData;
}

// ===================== 4. 构建Multicall V3批量调用参数 =====================
/**
 * 批量构建Multicall V3的calls参数
 * @param {Array<string>} privateKeys - 无Gas地址私钥列表
 * @param {Array<string>} amounts - 对应转移数量
 * @returns {Promise<Array<any>>} Multicall3的calls参数
 */
async function buildMulticall3Calls(privateKeys, amounts) {
  const calls = [];
  for (let i = 0; i < privateKeys.length; i++) {
    const privateKey = privateKeys[i];
    const amount = amounts[i];
    // 转换无Gas地址为波场T开头格式
    const fromAddress = relayerTronWeb.address.fromPrivateKey(privateKey);
    // 构建TRC20 transferFrom的callData
    const callData = await buildTRC20CallData(fromAddress, amount);
    // 构建Multicall3单个调用项
    calls.push({
      target: relayerTronWeb.address.toHex(config.tokenAddress), // 转Hex格式（Multicall3要求）
      allowFailure: false, // 失败则整笔回滚（可设为true容错）
      callData: callData, // 编码后的transferFrom调用数据
    });
  }
  return calls;
}

// ===================== 5. 中继节点提交Multicall V3交易 =====================
/**
 * 中继节点调用波场Multicall V3，批量执行TRC20 transferFrom
 * @param {Array<any>} multicallCalls - Multicall3的calls参数
 */
async function submitMulticall3Transaction(multicallCalls) {
  // 初始化Multicall3合约实例
  const multicall3Contract = await relayerTronWeb.contract(multicall3Abi, config.multicall3Address);
  
  // 构建并发送批量交易（中继节点代付带宽/能量）
  const txResult = await multicall3Contract.aggregate3(multicallCalls).send({
    feeLimit: config.feeLimit, // 手续费上限（根据地址数量调整）
    callValue: 0,
    expiration: config.signatureExpireTime,
  });

  console.log("Multicall3交易提交成功！");
  console.log("TxID：", txResult);
  console.log("交易详情：", `https://tronscan.org/#/transaction/${txResult}`);
  return txResult;
}

// ===================== 6. 离线授权预处理（关键：TRC20授权） =====================
/**
 * 无Gas地址离线签名approve交易（授权Multicall3转移代币，无需上链提交）
 * 注：需确保中继节点先广播该approve签名交易（或提前授权）
 * @param {string} privateKey - 无Gas地址私钥
 * @param {string} amount - 授权数量（最小单位）
 * @returns {Promise<string>} 签名后的approve交易Hex
 */
async function signTRC20Approve(privateKey, amount) {
  const ownerTronWeb = new TronWeb(
    config.fullNode,
    config.solidityNode,
    config.eventServer,
    privateKey
  );
  const ownerAddress = ownerTronWeb.address.fromPrivateKey(privateKey);
  
  // 构建approve交易（授权Multicall3合约转移代币）
  const tokenContract = await ownerTronWeb.contract([
    {
      "constant": false,
      "inputs": [
        { "name": "spender", "type": "address" },
        { "name": "value", "type": "uint256" }
      ],
      "name": "approve",
      "outputs": [{ "name": "success", "type": "bool" }],
      "type": "function"
    }
  ], config.tokenAddress);

  // 构建离线交易参数
  const txParams = await tokenContract.approve(
    config.multicall3Address, // 授权Multicall3合约
    amount // 授权数量（建议等于转移数量）
  ).buildTransaction({
    feeLimit: config.feeLimit,
    expiration: config.signatureExpireTime,
  });

  // 离线签名（无Gas地址签名，由中继节点广播）
  const signedTx = await ownerTronWeb.trx.sign(txParams, privateKey);
  return signedTx.raw_data_hex;
}

// ===================== 7. 主执行流程 =====================
async function main() {
  // 1. 无Gas地址私钥列表（离线签名用）
  const privateKeys = [
    "你的无Gas地址私钥1",
    "你的无Gas地址私钥2",
    // ... 更多私钥
  ];

  // 2. 对应转移数量（最小单位，如1 USDT=1e6）
  const amounts = [
    "1000000", // 1 USDT
    "2000000", // 2 USDT
    // ... 更多数量
  ];

  // 校验长度一致
  if (privateKeys.length !== amounts.length) {
    throw new Error("私钥列表和数量列表长度必须一致");
  }

  // 3. 【预处理】无Gas地址离线签名approve（授权Multicall3）
  console.log("开始离线签名approve交易...");
  const approveSignatures = [];
  for (let i = 0; i < privateKeys.length; i++) {
    const signatureHex = await signTRC20Approve(privateKeys[i], amounts[i]);
    approveSignatures.push(signatureHex);
    console.log(`地址${i+1} approve签名完成：`, signatureHex);
    // 中继节点广播approve交易（可选：批量广播后再执行Multicall）
    // await relayerTronWeb.trx.sendRawTransaction(signatureHex);
  }

  // 4. 构建Multicall3批量调用参数
  console.log("构建Multicall3调用数据...");
  const multicallCalls = await buildMulticall3Calls(privateKeys, amounts);

  // 5. 中继节点提交Multicall3交易（代付资源）
  await submitMulticall3Transaction(multicallCalls);
}

// 执行主函数
main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error("执行失败：", error);
    process.exit(1);
  });