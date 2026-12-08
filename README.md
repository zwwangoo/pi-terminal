# Terminal (local.terminal)

PI-Desktop 工作面板里的内嵌终端：xterm.js 前端 + python3 PTY relay，在当前工作区打开登录 shell（`$SHELL -l`）；远程项目则通过 ssh 在远程主机的项目目录里打开。需要 PATH 里有 python3（macOS 自带）。远程项目另需本机有 `ssh` 和 `sqlite3`（macOS 自带）。

## 目录

```
manifest.json            插件清单：视图 terminal、命令 local.terminal.open / local.terminal.killTmux、设置项与权限
src/main.src.js          插件进程：会话、长轮询、背压、设置、输入法切换；含 __RELAY_SRC__ 占位
src/ring-buffer.js       每会话输出环形缓冲
src/relay.py             PTY relay（pty.fork + select）；可选 tmux 模式（建会话 + 最小配置 + 附着），构建时内嵌进 main.js
src/views/               面板：index.html / panel.js / panel.css
scripts/build.js         组装 dist/local.terminal/（拷入 xterm 与 addon、内嵌 relay）
test/ring-buffer.js      环形缓冲单测
test/shortcut.js         ⌘T 命令：注册、唤起视图、被拒时不抛错
test/e2e.js              离线端到端（mock pi，直连 onPanelInvoke，会起真实 shell）
test/tmux.js             tmux 模式（独立 socket）：重载后接回、项目隔离、前缀键脱离、关标签 kill、缺 tmux 时的行为
test/remote.js           远程项目：用假 ssh 在本机执行远端命令，覆盖主机解析、命令构造与引用、各类报错、远程 tmux、跨项目滞后 ws 竞态
test/panel.js            面板状态机与竞态：epoch/bootId 守卫、stale 拒绝、非阻塞 enter、热重载重附着
test/harness.js          HTTP 假桥接，可在浏览器里预览面板
dist/                    构建产物（不入库）
```

## 构建与发布

```bash
npm ci
npm run build            # -> dist/local.terminal/
npm test
```

在 PI-Desktop 里对 `dist/local.terminal` 跑 PluginCheck / PluginPack（只认当前工作区内的相对路径），在插件页安装生成的 `.piplug`。发版前同步改 `manifest.json` 和 `package.json` 的版本号。

## 功能

- **按会话隔离**：终端和对话会话一一绑定。会话 ID 取自宿主的 `session.getActive`，面板只显示当前会话的终端。宿主只把 `session:activated` 发给插件主进程，面板收不到，所以面板用长轮询 `term.watch` 跟随：主进程收到事件就立即应答，没有事件时每 300ms 自查一次，切换通常在几十毫秒内完成。最近用过的 6 个会话的终端留在面板里（隐藏而不销毁，也不再轮询），切回来只是显示加续读，不重建、不回放；更早的会话释放面板里的 xterm，切回来时重新 attach 并回放。新会话第一次打开面板会新开一个终端。取不到会话（宿主不支持，或没有选中会话）时退回按项目隔离。宿主不会通知会话被删除，所以后台 shell 总数上限 32，超出后回收最久没人碰过的那个。只有一个终端时隐藏标签栏，悬停右上角出现 `+`。
- **⌘T 打开终端**：设置项 `openShortcut`（默认 `Mod+T`，Windows/Linux 为 Ctrl+T）在对话窗口里把终端面板切到前台，没有终端页签就新建一个；⌘K 命令面板里也有「打开终端」。焦点在终端里时，⌘T 是新建标签。
- **面板快捷键**：⌘C 仅在有选区时复制（Ctrl+C 始终是中断）、⌘V 粘贴（bracketed paste）、⌘A 全选、⌘K 清除滚动缓冲、⌘+ / ⌘- / ⌘0 缩放字体（只认 ⌘，Ctrl+- 留给 readline）、⌘T / ⌘W 新建 / 关闭标签；非 mac 用 Ctrl+Shift+C / V。
- **右键菜单**：复制、粘贴、粘贴为单行（换行折成空格，防止多行命令直接执行）、全选、清除滚动缓冲、新建 / 关闭标签；悬停在 http(s) 链接上时多出「打开链接 / 复制链接地址」。支持键盘导航，跟随宿主明暗主题与语言。
- **链接**：点击终端里的 http(s) 链接，经宿主 `shell.openExternal` 用默认浏览器打开；失败原因写到状态行。
- **远程项目**（0.5.0；0.5.1 修复切换串台）：项目在远程主机上（路径形如 `remote-project:<id>`）时，终端在该主机的项目目录里打开，由本机 `ssh` 连过去，不会退回本地 shell。0.5.1 起位置（本地/远程与目录）直接取自会话快照 `session.getActive().projectPath`，不再受滞后的 `workspace.get()` 影响，跨项目切换不再串台；列表过滤双向隔离本地/远程并校验 `hostKey`。右上角角标和标签上的橙色小标签显示主机名，一眼看出命令落在哪台机器上。主机以项目自己的绑定为准（只读查询 `~/.pi-desktop/pi.sqlite` 里的 `projectGroups` 记录）；只有读不到绑定时才用设置项 `remoteHost`（填主机名称或 hostKey，必须是以 SSH 方式添加的主机）补位，它不会覆盖绑定。没有绑定也没有设置时不去猜（即使只有一台主机带 SSH 信息），直接在新建标签时报错并列出可选主机，免得命令落到别的机器上。打开标签前先做一次预检（一次 ssh）：主机连不上、tmux 标签但远端没有 tmux、项目目录进不去，都会作为错误显示在面板上，不会留下一个马上退出的标签。SSH 的地址、端口、用户、密钥文件取自 `~/.pi-desktop/remote-hosts.json`，认证用你自己的密钥文件或 ssh-agent，`BatchMode`，不会询问口令；不是以 SSH 方式添加的主机（没有 SSH 信息）连不上，会明确报错。开启 `tmuxMode` 时，tmux 跑在远程主机上（同样是私有 socket `pi-terminal`），断线、重载插件、重启宿主后会话仍在，下次打开自动接回；关标签结束的是远程那个会话，「结束所有 tmux 后台会话」也会清理当前项目所在主机（以及本次运行中用过的主机）上的会话：这会结束那台主机上插件私有 socket 里的所有会话，包括你另一台电脑在同一主机上开的。关标签时发给远端的 `kill-session` 是尽力而为，网络断着时远端会留下会话，下次发现时会重新出现，可用这个命令清掉。远程主机需要有 tmux，没有时终端里会提示。目录名含单引号或反斜杠会被拒绝（远端命令行要同时兼容 sh 和 fish）。
- **输入法自动切换**（仅 macOS，默认关闭，需 `brew install im-select`）：点进终端时切到英文（`imeTarget`），离开时切回原输入源；如果离开时你已手动换成别的输入源，则不覆盖。
- **tmux 持久会话**（`tmuxMode`，默认关闭，需要已安装 tmux）：开启这个开关后，每个标签是插件专用 tmux 服务（`tmux -L pi-terminal`）里的一个会话，会加载你自己的 `~/.tmux.conf`（或 `~/.config/tmux/tmux.conf`），两者都没有时才用插件自带的最小配置。关掉面板、重载或卸载插件、重启宿主，shell 和里面跑的程序都还在，下次打开同一个对话会话会自动接回；关闭标签、`exit` 才真正结束。开关关闭时已经开着的普通 shell 标签不会被改成 tmux，也不会被杀：开启开关后重开面板，该会话没有 tmux 标签就会自动新建一个并切过去，旧的 shell 标签留着，用完自己关。哪个标签在 tmux 里一眼可见：多标签时 tmux 标签带青色 `tmux` 小标签，只有一个标签时右上角常驻 `tmux` / `shell` 角标，悬停显示会话名。命令面板里的「结束所有 tmux 后台会话」（`local.terminal.killTmux`）会一次清掉所有遗留会话，不受开关当前状态影响。

### 设置

设置弹窗里的项：`openShortcut`、`remoteHost`（远程项目用哪台主机，留空即自动识别）、`linkNeedsModifier`（按住 ⌘/Ctrl 才打开链接）、`pasteSingleLine`（⌘V 与右键「粘贴」默认折成单行）、`imeAutoSwitch`、`tmuxMode`（开关，默认关闭；开启时必须装了 tmux，找不到会在新建标签时报错，不会悄悄退回普通 shell）。

以下三项没有放进弹窗（宿主的文本框比开关高很多，排版参差，manifest 又不能调样式），需手改 `~/.pi-desktop/plugins/data/local.terminal/settings.json`（不存在就新建一个 JSON 对象）：

- `fontSize`：默认 13，范围 8–32。用 ⌘+ / ⌘- / ⌘0 调整会自动保存，一般不用手改。
- `fontFamily`：默认空，即内置字体栈 `ui-monospace, "SF Mono", Menlo…`（未指定中文回退字体）。例：`"fontFamily": "JetBrains Mono"`。
- `imeTarget`：默认 `com.apple.keylayout.ABC`。

手改后，在设置弹窗里保存一次或重载插件才会生效：宿主只在弹窗保存时推送设置，插件订阅了这个推送就不再轮询。

## 实现要点

- **输出通道**：宿主没有「插件 → 面板」的推送接口，输出靠 `term.poll` 长轮询，按键由 `term.write` 合并批量发送。每段输出带单调递增的 `seq`，`poll` 从上次渲染的位置续读，重试只会重复、不会跳过；`term.attach` 回放缓冲并返回 `nextSeq`，旧的 poller 通过 `gen` 被顶掉。
- **缓冲与背压**：每会话保留 1 MiB，裁剪只丢整块。有面板在读且落后超过 512 KiB 时暂停 pty，追到 128 KiB 以下恢复；5 秒内没人轮询（面板关了、切到别的项目）就不暂停，改为丢最旧的块，后台 shell 不会被冻结。只有面板停顿后接着读、中间那段已被丢掉时，`poll` 才返回 `truncated`，面板打出 `[output dropped…]`。
- **设置读取**：面板通过 `term.settings` 取值（每 2 秒，以及聚焦、可见性变化时），`term.saveFont` 写回字号（防抖 0.6 秒）。后端与输入法共用一份缓存：有宿主推送事件就只读一次，没有就按 3 秒 TTL 重读。插件自己 `setSettings` 不会触发推送，所以保存字号时自己更新缓存，失败则还原。清洗规则：字号取整并限幅，非正数 / 非数字用默认值；字体名去掉 `; { } < > \` 和换行、限 200 字符，用 `CSS.supports` 校验，不合法时逐级降级到内置字体栈；开关只认 `true`。
- **输入法**：面板监听 focus / blur / visibilitychange / pagehide，另每 500 ms 用 `document.hasFocus()` 对账（宿主切页签时不保证发 blur）。每个面板文档带 `client` id，后端只认最后一次上报聚焦的文档发来的失焦。插件进程把焦点变化排成串行队列，按「想要英文」「已经切过」两个状态收敛，重复事件不会重复调用 im-select；切换失败时保留记住的原输入源，下一次焦点变化或 `onUnload` 时重试。im-select 从 `/opt/homebrew/bin` 等路径自动探测，找不到的结果缓存 5 秒；测试时可用环境变量 `PI_TERMINAL_IM_SELECT` 指定路径。
- **远程后端**：relay 的 spec 多一种 `{"exec": [argv...]}`，relay 只负责把这条命令放进本地 pty 里运行，其余读写、窗口大小、背压都不变。命令是 `ssh -tt -o BatchMode=yes … user@host "<远端命令>"`，远端命令是 `sh -c '<脚本>' sh <参数…>`：所有可变值（目录、socket、会话名、key）都作为位置参数传入并放进单引号，脚本里不含单引号和反斜杠，所以远端登录 shell 是 bash、zsh 还是 fish 都解析得一样。远端先补全 PATH（Homebrew 目录），再 `cd "$1" && exec "${SHELL:-/bin/sh}" -l`。远程 tmux 的脚本与本地的 `relay.py` 逻辑一致：会话不存在才创建（没有用户 tmux 配置时才应用最小配置）、打上 `@pi_key` 标记、`attach-session -d`。远程的 `has-session` / `list-sessions` / `kill-session` / `kill-server` 走无 pty 的 `ssh -T`；`has-session` 只有 tmux 自己回答才算数（1：会话没了，127：主机上没有 tmux），ssh 失败（255）或超时按“还活着”处理，断网不会把还在跑的标签关掉。会话发现每个主机只做一次，并发的 `term.list` 共用同一次 ssh；`term.list` 最多等它 3 秒，主机不通时不会拖住面板，找到的会话在之后的列表里出现；失败后 30 秒才重试。接回已有会话时不使用记录的目录，所以目录名带引号的会话也能接回。测试可用 `PI_TERMINAL_SSH` 指定 ssh、`PI_TERMINAL_DATA_DIR` 指定数据目录、`PI_TERMINAL_SQLITE` 指定 sqlite3。
- **tmux 后端**：relay 多接一个可选的 JSON 参数。有参数时它先在私有 socket（`tmux -L pi-terminal`，由 tmux 自己加载用户的 `~/.tmux.conf`；私有服务是第一次建会话时才启动的，之后改了配置文件需 `source-file` 或结束所有 tmux 后台会话后重开才生效）上确保会话存在（没有就 `new-session -d`），若用户没有 tmux 配置文件，再通过标准输入灌入 `relay.py` 里写死的最小配置（`status off`、`mouse on`、`history-limit 20000`、`escape-time 10`、`focus-events`、`set-clipboard on`、truecolor），最后 `attach-session -d` 到会话上；没有参数就和以前一样直接起登录 shell。会话名是 `pit_<项目哈希>_<时间戳>`，项目的精确 key 存在会话的 `@pi_key` 上。tmux 会话的 `term.attach` 不回放环形缓冲，而是重新起一个 relay 客户端让 tmux 整屏重绘（旧客户端被 `-d` 顶掉）；`term.list` 里的 `exited` 对 tmux 会话表示“会话已不存在”，只是客户端退出（前缀键脱离）不算。关标签（`term.close`）会 `kill-session`，卸载插件只脱离客户端。`term.list` 在开关开着时第一次被调用（以及开关从关到开后）用 `list-sessions` 把遗留的会话重新登记，第一次 attach 时才起 relay。`term.list` 还返回 `tmuxWanted`，面板据此在项目只有普通 shell 时补开一个 tmux 标签。测试可用 `PI_TERMINAL_TMUX` 指定 tmux 路径、`PI_TERMINAL_TMUX_SOCK` 指定 socket 名、`PI_TERMINAL_TMUX_HOME` 指定 HOME（避免读到真实的 `~/.tmux.conf`），以免碰到真实会话。

## 已知限制

- ⌘T 是窗口内快捷键，不用宿主的系统级全局快捷键，以免抢走其它应用的 ⌘T。终端已在前台时再按不会收起。按 ⌘T 后要点一下面板才能输入：宿主切换视图时不转移键盘焦点，面板侧 `window.focus()` 也拿不到焦点。
- 面板内快捷键只在焦点位于面板时有效。程序开启鼠标上报（vim 等）时，要按住 Shift 右键才弹出本菜单；鼠标选择则按住 Option（macOS）/ Shift（其它系统）；tmux 标签例外：右键始终弹本菜单，不再转给 tmux（tmux 自带的右键菜单因此用不了），左键和滚轮仍交给 tmux。右键链接项只覆盖 http(s)。
- 宿主只放行 http(s) / mailto 链接，`file://` 和纯路径不会打开。
- 输入法切换是系统级的，焦点在终端期间其它输入框也是英文；目标必须是系统里已启用的输入源。im-select 失败（被移除、超时、拒绝）时可能停留在英文，状态行不提示，只有 `ime.state` 能看到 `error`。
- 剪贴板优先走宿主通道，被拒时退回 `navigator.clipboard`，两边都失败则在状态行提示 4 秒。
- 以下行为只做过离线测试，需在宿主里人工确认：点进 / 点出终端时输入法切换的时序、剪贴板回退路径、右键与 ⌘+ / ⌘- 是否被宿主先截走、桥接延迟与字体渲染。
- **tmux 模式**（`tmuxMode`）：窗口大小跟随最后一个附着的面板；前缀键以你的 tmux 配置为准（默认 `Ctrl+B`），默认前缀下 `Ctrl+B d` 只会让该标签的客户端脱离：标签里提示“已从 tmux 脱离，会话仍在后台运行，按回车重新接入”，按回车即接回（tmux 重绘整屏），点标签上的 × 才真正结束会话。是否开启 `mouse on` 取决于你的配置；开启时滚轮滚动的是 tmux 自己的历史，鼠标选择也由 tmux 接管，**选多行文字：按住 Option（Windows / Linux 是 Shift）再拖动**（tmux 标签和开了鼠标上报的程序里，右键菜单底部会有这条灰色提示），由面板自己选择，然后 ⌘C 或右键「复制」进系统剪贴板；不按修饰键的拖动是 tmux 自己的选择，只进 tmux 缓冲区，没有接到系统剪贴板（OSC 52 未处理）。没有 tmux 的环境（含 Windows）里开关不可用：新建标签会报错，关掉开关即可。
- tmux 的会话归属靠 tmux 会话上的 `@pi_key` 标记恢复（0.4.0 起标记是对话会话 ID，取不到会话时是项目）；手动在这个 socket 上改名或删掉该标记的会话，重载后不会出现在任何会话里（用“结束所有 tmux 后台会话”清理）。0.3.0 按项目建的 tmux 会话（标记是项目）升级后只在取不到会话的情况下可见，在会话里不会出现，也不会被结束，用同一条命令清理。tmux 会话不受 32 个上限回收。关掉开关后：当前插件进程里已经登记的 tmux 标签还能继续用（接入、关闭都行），新建的是普通 shell；重载插件或重启宿主后，遗留的 tmux 会话不再出现在任何项目里，但也不会被结束，要清理就运行上面的命令。开关从关到开时会重新查找遗留会话。
- 远程项目绑定读不到时（例如 `pi.sqlite` 瞬时不可读），`term.list` 会保留当前 key 下已有的远程会话，避免把活 shell 藏起来；从 0.5.0 升级到 0.5.1 后如面板页面未自动刷新，重开一次终端面板即可启用基于 `bootId` 的热重载自动重附着。
