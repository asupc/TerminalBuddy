// 后端桥接服务按域拆分后的统一出口。
// 消费方既有的 `import ... from '../services/tauri'` 路径全部解析到这里。
export * from './agentCli';
export * from './agentRelay';
export * from './aiChat';
export * from './antigravityAccounts';
export * from './antigravityHistory';
export * from './claudeEnhance';
export * from './claudeHistory';
export * from './codexHistory';
export * from './claudeHook';
export * from './clientData';
export * from './codexProviders';
export * from './clipboard';
export * from './defaultTerminal';
export * from './events';
export * from './fs';
export * from './git';
export * from './profiles';
export * from './scheduledTasks';
export * from './settings';
export * from './ssh';
export * from './system';
export * from './templates';
export * from './terminal';
export * from './update';
export * from './web';
export * from './window';
