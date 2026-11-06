# 内置 JS 源库（drpy 语料）

本目录的爬虫源快照取自开源项目 Hululu007/drpy-node（GPL-3.0）的 `spider/` 目录
（js / js_dr2 / js_dr2_old / catvod / catLib），抓取时间 2026-10-30，仅作本地数据内置，
版权归各爬虫源作者所有。外部源引擎（lib/ext-source-engine.js）在沙箱中加载执行这些源，
用于：① 外部配置中 jar 站点（csp_*）的名称等价替换；② 作为"JS 源库"内置源整体启用。
