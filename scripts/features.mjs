/**
 * Feature map from docs/implementation-plan.md §4. `requires` is the acceptance
 * environment that a run must actually have for the feature to count as passed:
 *   local  – any machine with real Node/npm/Remotion/filesystem
 *   mac    – a real macOS host (the service's target platform)
 *   cross  – Linux agent + Mac service + HTTP project/artifact transfer (F21)
 *   doc    – manual documentation acceptance (F22)
 * A feature is only `passed` when its own checks passed in the required environment
 * and all of its dependencies are `passed` (plan §5: 依赖未通过前，相关 feature 不标记通过).
 */
export const FEATURES = [
	{id: 'F01', name: '服务配置', goal: '固定配置和存储位置启动', env: '临时工作目录', requires: 'local', deps: []},
	{id: 'F02', name: '远程 MCP 连接', goal: 'Linux Agent 能发现和调用工具', env: '真实 HTTP/MCP', requires: 'local', deps: ['F01']},
	{id: 'F03', name: '调用认证', goal: 'MCP 调用拒绝缺失或错误令牌', env: '真实 HTTP/MCP', requires: 'local', deps: ['F02']},
	{id: 'F04', name: '工程路径解析', goal: '兼容输入按 Home 相对路径定位并限制允许根', env: '临时目录及两端（跨主机证据见 F21）', requires: 'local', deps: ['F01']},
	{id: 'F05', name: '运行环境检查', goal: '准确报告 Mac 渲染条件', env: '真实 Mac', requires: 'mac', deps: ['F01']},
	{id: 'F06', name: '工程快照', goal: '从上传版本或兼容共享工程取得稳定、自包含的输入', env: '文件系统', requires: 'local', deps: ['F04']},
	{id: 'F07', name: 'Mac 依赖安装', goal: '在 Mac 工作副本准备项目本地依赖', env: '真实 Mac/npm', requires: 'mac', deps: ['F05', 'F06']},
	{id: 'F08', name: '依赖复用', goal: '仅在环境变化时重新准备依赖', env: '真实 Mac/npm', requires: 'mac', deps: ['F07']},
	{id: 'F09', name: '浏览器管理', goal: '所有任务使用明确的 Mac 浏览器', env: '真实 Mac/浏览器', requires: 'mac', deps: ['F05']},
	{id: 'F10', name: '合成查询', goal: '返回工程实际可渲染内容', env: '真实 Remotion', requires: 'local', deps: ['F07', 'F09', 'F13']},
	{id: 'F11', name: '单帧预览', goal: '指定帧和参数生成 PNG', env: '真实 Remotion', requires: 'local', deps: ['F07', 'F09', 'F12', 'F13', 'F14']},
	{id: 'F12', name: '异步任务提交', goal: '长操作立即返回可追踪任务 ID', env: 'MCP 集成', requires: 'local', deps: ['F02', 'F04']},
	{id: 'F13', name: '任务调度', goal: '控制并发并保护工程工作副本', env: '调度集成', requires: 'local', deps: ['F12']},
	{id: 'F14', name: '状态与错误查询', goal: 'Agent 能追踪进度和定位失败', env: 'MCP 集成', requires: 'local', deps: ['F12', 'F13']},
	{id: 'F15', name: '任务取消', goal: '排队和运行中任务均可停止', env: 'Mac 进程', requires: 'mac', deps: ['F13', 'F14']},
	{id: 'F16', name: '视频渲染', goal: '项目本地 CLI 输出有效 MP4/MOV，支持局部范围与按次编码', env: '真实 Remotion', requires: 'local', deps: ['F07', 'F09', 'F12', 'F13', 'F14']},
	{id: 'F17', name: '成品验证与交付', goal: '只交付已验证的完整成品，支持托管下载和显式共享输出', env: '真实媒体工具及文件系统', requires: 'local', deps: ['F04', ['F11', 'F16']]},
	{id: 'F18', name: '服务重启恢复', goal: '重启后仍能查询并正确识别任务', env: '真实进程重启', requires: 'local', deps: ['F12', 'F13', 'F14', 'F15', 'F16', 'F17']},
	{id: 'F19', name: '工程缓存清理', goal: '删除指定工程的可再生成数据', env: '文件系统', requires: 'local', deps: ['F04', 'F06', 'F07', 'F08']},
	{id: 'F20', name: '清理协调与复用', goal: '清理不打断任务，重复调用结果稳定', env: 'MCP/文件系统集成', requires: 'local', deps: ['F13', 'F19']},
	{id: 'F21', name: 'Linux → Mac 全流程', goal: '上传工程、实际跨主机制作、下载校验和清理', env: 'Linux + Mac + HTTP 文件接口', requires: 'cross', deps: ['F02', 'F03', 'F04', 'F05', 'F06', 'F07', 'F08', 'F09', 'F10', 'F11', 'F12', 'F13', 'F14', 'F15', 'F16', 'F17', 'F18', 'F19', 'F20']},
	{id: 'F22', name: '启动与使用说明', goal: '按文档可部署并完成一次制作', env: '文档操作验收', requires: 'doc', deps: ['F01', 'F02', 'F03', 'F04', 'F05', 'F06', 'F07', 'F08', 'F09', 'F10', 'F11', 'F12', 'F13', 'F14', 'F15', 'F16', 'F17', 'F18', 'F19', 'F20', 'F21']},
	{id: 'F23', name: '批量静帧拼图', goal: '一次浏览器生成指定顺序的完整 PNG 拼图', env: '真实 Remotion/PNG', requires: 'local', deps: ['F11', 'F13', 'F14', 'F17']},
	{id: 'F24', name: '无共享目录的 HTTP 工程与产物传输', goal: 'HTTP 上传工程、私有渲染、下载及独立校验', env: '实际服务、HTTP、文件系统与渲染工具', requires: 'local', deps: []},
	{id: 'F25', name: '托管产物生命周期', goal: '容量、过期、下载保护与崩溃恢复', env: '实际文件系统与持久化记录', requires: 'local', deps: []},
	{id: 'F26', name: '免认证工程上传与成品下载', goal: '公开 POST/GET/HEAD，上传客户端不读令牌；MCP 与源码删除仍认证', env: '实际 HTTP 与文件系统', requires: 'local', deps: []},
	{id: 'F27', name: '自带使用说明', goal: '调用方只连 MCP 即可取得工程规则与流程，示例按文档路径实际渲染通过', env: '真实 HTTP/MCP 与 Remotion', requires: 'local', deps: ['F24']},
];

export const STATUSES = ['not_run', 'passed', 'failed', 'blocked'];

export const featureById = (id) => FEATURES.find((f) => f.id === id);

/** Expands `F04`, `f4`, `F10-F14`, `all` into feature IDs. */
export const parseFeatureArgs = (args, {allIds = FEATURES.map((f) => f.id)} = {}) => {
	if (args.length === 0 || args.includes('all')) return allIds;
	const norm = (s) => {
		const m = /^f?(\d{1,2})$/i.exec(s.trim());
		if (!m) throw new Error(`Not a feature ID: ${s}`);
		return `F${m[1].padStart(2, '0')}`;
	};
	const out = new Set();
	for (const arg of args.flatMap((a) => a.split(','))) {
		if (!arg) continue;
		const range = /^(\w+)-(\w+)$/.exec(arg);
		if (range) {
			const [a, b] = [norm(range[1]), norm(range[2])];
			for (const id of allIds) if (id >= a && id <= b) out.add(id);
		} else {
			const id = norm(arg);
			if (!featureById(id)) throw new Error(`Unknown feature: ${id}`);
			out.add(id);
		}
	}
	return [...out].sort();
};

/**
 * Final status for one feature. `own` is the result of its own checks in this run;
 * `statusOf(dep)` returns the final status of a dependency.
 */
export const resolveStatus = (feature, own, {platform, statusOf}) => {
	const reasons = [];
	if (own === 'failed') return {status: 'failed', reasons: ['own checks failed']};
	if (own === 'not_run') return {status: 'not_run', reasons: ['no checks were executed']};
	if (feature.requires === 'mac' && platform !== 'darwin') {
		reasons.push(`acceptance requires a real Mac; this run is on ${platform}`);
	}
	if (feature.requires === 'cross') reasons.push('acceptance requires a real Linux agent, Mac service and the selected file-delivery workflow');
	if (feature.requires === 'doc') reasons.push('acceptance requires following the documentation on a clean Mac (manual)');
	for (const dep of feature.deps) {
		const alternatives = Array.isArray(dep) ? dep : [dep];
		const statuses = alternatives.map((d) => statusOf(d));
		if (!statuses.includes('passed')) {
			reasons.push(`dependency ${alternatives.join('/')} is ${statuses.join('/')}`);
		}
	}
	return reasons.length ? {status: 'blocked', reasons} : {status: 'passed', reasons: []};
};
