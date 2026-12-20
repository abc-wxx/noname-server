/**
 * 无名杀联机大厅 —— Cloudflare Workers + Durable Objects 版
 *
 * 忠实移植自 libccy/noname 的 game/server.js（原版为 Node.js + ws，监听 8080）。
 * 协议与原版完全一致，游戏客户端无需任何修改，只需把"联机地址/联机大厅"
 * 填成 wss://<你的worker地址>:443 即可。
 *
 * ── 协议摘要（WebSocket 文本帧，内容为 JSON 数组）─────────────────────
 * 连接建立后服务器立即推送：
 *     ["roomlist", 房间列表, 约战列表, 在线列表, 本连接wsid]
 * 客户端发送 ["server", 类型, ...参数]：
 *     key          [onlineKey, version]        登记身份（连接后 2 秒内必须发，否则断开）
 *     create       key, nickname, avatar[, config, mode]   创建房间（建房者即房主）
 *     enter        key, nickname, avatar       加入房间（key 为房主的 onlineKey）
 *     changeAvatar nickname, avatar            改昵称/头像
 *     server       cfg?                        服务器模式占房（旧版遗留）
 *     events       cfg, id, type               约战（创建/加入/退出）
 *     config       config                      房主更新房间配置（开始游戏等）
 *     status       str                         设置在线状态
 *     send         wsid, message               房主 → 指定成员 转发消息
 *     close        wsid                        房主踢人
 * 房间成员的其它消息会被原样转发给房主：["onmessage", wsid, message]
 * 服务器每 60 秒发一次 "heartbeat"，客户端需回传 "heartbeat"，否则视为断线。
 */

export default {
	async fetch(request, env) {
		const upgrade = request.headers.get("Upgrade") || "";
		if (upgrade.toLowerCase() === "websocket") {
			// 所有连接路由到同一个 Durable Object，作为全局大厅
			const id = env.HUB.idFromName("hall");
			const stub = env.HUB.get(id);
			return stub.fetch(request);
		}
		return new Response("无名杀联机大厅已运行（本服务只接受 WebSocket 连接）\n", {
			status: 200,
			headers: { "Content-Type": "text/plain; charset=utf-8" },
		});
	},
};

export class HallHub {
	constructor(state, env) {
		this.state = state;
		this.env = env;

		// ── 以下状态与原版 game/server.js 完全一致 ──
		this.bannedKeys = [];
		this.bannedIps = [];
		this.rooms = [];
		this.events = [];
		this.clients = {};
		this.bannedKeyWords = [];

		const self = this;

		// 原版 messages 对象：内部 this 指向发起消息的客户端（ws 连接）
		this.messages = {
			create: function (key, nickname, avatar, config, mode) {
				if (this.onlineKey != key) return;
				this.nickname = self.getNickname(nickname);
				this.avatar = avatar;
				const room = {};
				self.rooms.push(room);
				this.room = room;
				delete this.status;
				room.owner = this;
				room.key = key;
				this.sendl("createroom", key);
			},

			enter: function (key, nickname, avatar) {
				this.nickname = self.getNickname(nickname);
				this.avatar = avatar;
				let room = false;
				for (const i of self.rooms) {
					if (i.key == key) {
						room = i;
						break;
					}
				}
				if (!room) {
					this.sendl("enterroomfailed");
					return;
				}
				delete this.status;
				if (room.owner) {
					// 原版此处有一个引用未定义变量 config/mode 的服务器模式分支（条件恒假），移植时省略
					if (
						!room.config ||
						(room.config.gameStarted && (!room.config.observe || !room.config.observeReady))
					) {
						this.sendl("enterroomfailed");
					} else {
						this.room = room;
						this.owner = room.owner;
						this.owner.sendl("onconnection", this.wsid);
					}
					self.updaterooms();
				}
			},

			changeAvatar: function (nickname, avatar) {
				this.nickname = self.getNickname(nickname);
				this.avatar = avatar;
				self.updateclients();
			},

			server: function (cfg) {
				if (cfg) {
					this.servermode = true;
					const room = self.rooms[cfg[0]];
					if (!room || room.owner) {
						this.sendl("reloadroom", true);
					} else {
						room.owner = this;
						this.room = room;
						this.nickname = self.getNickname(cfg[1]);
						this.avatar = cfg[2];
						this.sendl("createroom", cfg[0], {}, "auto");
					}
				} else {
					for (let i = 0; i < self.rooms.length; i++) {
						if (!self.rooms[i].owner) {
							self.rooms[i].owner = this;
							self.rooms[i].servermode = true;
							this.room = self.rooms[i];
							this.servermode = true;
							break;
						}
					}
					self.updaterooms();
				}
			},

			key: function (id) {
				if (!id || typeof id != "object") {
					this.sendl("denied", "key");
					this.close();
					clearTimeout(this.keyCheck);
					delete this.keyCheck;
					return;
				} else if (self.bannedKeys.indexOf(id[0]) != -1) {
					self.banIp(this._ip);
					this.close();
					clearTimeout(this.keyCheck);
					delete this.keyCheck;
					return;
				}
				this.onlineKey = id[0];
				clearTimeout(this.keyCheck);
				delete this.keyCheck;
			},

			events: function (cfg, id, type) {
				if (self.bannedKeys.indexOf(id) != -1 || typeof id != "string" || this.onlineKey != id) {
					self.banIp(this._ip);
					this.close();
					return;
				}
				let changed = false;
				const time = new Date().getTime();
				if (cfg && id) {
					if (typeof cfg == "string") {
						for (let i = 0; i < self.events.length; i++) {
							if (self.events[i].id == cfg) {
								if (type == "join") {
									if (self.events[i].members.indexOf(id) == -1) {
										self.events[i].members.push(id);
									}
									changed = true;
								} else if (type == "leave") {
									const index = self.events[i].members.indexOf(id);
									if (index != -1) {
										self.events[i].members.splice(index, 1);
										if (self.events[i].members.length == 0) {
											self.events.splice(i--, 1);
										}
									}
									changed = true;
								}
							}
						}
					} else if (
						cfg.hasOwnProperty("utc") &&
						cfg.hasOwnProperty("day") &&
						cfg.hasOwnProperty("hour") &&
						cfg.hasOwnProperty("content")
					) {
						if (self.events.length >= 20) {
							this.sendl("eventsdenied", "total");
						} else if (cfg.utc <= time) {
							this.sendl("eventsdenied", "time");
						} else if (self.isBanned(cfg.content)) {
							this.sendl("eventsdenied", "ban");
						} else {
							cfg.nickname = self.getNickname(cfg.nickname);
							cfg.avatar = cfg.nickname || "caocao";
							cfg.creator = id;
							cfg.id = self.getid();
							cfg.members = [id];
							self.events.unshift(cfg);
							changed = true;
						}
					}
				}
				if (changed) self.updateevents();
			},

			config: function (config) {
				const room = this.room;
				if (room && room.owner == this) {
					if (room.servermode) {
						room.servermode = false;
						if (this._onconfig) {
							if (self.clients[this._onconfig.wsid]) {
								this._onconfig.owner = this;
								this.sendl("onconnection", this._onconfig.wsid);
							}
							delete this._onconfig;
						}
					}
					room.config = config;
				}
				self.updaterooms();
			},

			status: function (str) {
				if (typeof str == "string") {
					this.status = str;
				} else {
					delete this.status;
				}
				self.updateclients();
			},

			send: function (id, message) {
				if (self.clients[id] && self.clients[id].owner == this) {
					try {
						self.clients[id].send(message);
					} catch (e) {
						self.clients[id].close();
					}
				}
			},

			close: function (id) {
				if (self.clients[id] && self.clients[id].owner == this) {
					self.clients[id].close();
				}
			},
		};
	}

	// ── 原版 util 对象 ──────────────────────────────────────────────

	// 原版 ws.sendl(...args)：把参数数组序列化成 JSON 文本帧
	sendl(client, ...args) {
		try {
			client.send(JSON.stringify(args));
		} catch (e) {
			try {
				client.close();
			} catch (e2) {}
		}
	}

	getNickname(str) {
		return typeof str == "string" ? str.slice(0, 12) : "无名玩家";
	}

	isBanned(str) {
		for (const i of this.bannedKeyWords) {
			if (str.indexOf(i) != -1) return true;
		}
		return false;
	}

	getid() {
		let id = Math.floor(1000000000 + 9000000000 * Math.random()).toString();
		while (this.clients[id]) {
			id = Math.floor(1000000000 + 9000000000 * Math.random()).toString();
		}
		return id;
	}

	banIp(ip) {
		if (typeof ip !== "string" || !ip || ip === "unknown") return;
		// IPv4 映射地址归一化（::ffff:1.2.3.4 → 1.2.3.4），并去重
		if (ip.indexOf("::ffff:") === 0) ip = ip.slice(7);
		if (this.bannedIps.indexOf(ip) == -1) this.bannedIps.push(ip);
	}

	getroomlist() {
		const roomlist = [];
		for (let i = 0; i < this.rooms.length; i++) {
			this.rooms[i]._num = 0;
		}
		for (const i in this.clients) {
			if (this.clients[i].room && !this.clients[i].servermode) {
				this.clients[i].room._num++;
			}
		}
		for (let i = 0; i < this.rooms.length; i++) {
			if (this.rooms[i].servermode) {
				roomlist[i] = "server";
			} else if (this.rooms[i].owner && this.rooms[i].config) {
				if (this.rooms[i]._num == 0) {
					this.rooms[i].owner.sendl("reloadroom");
				}
				roomlist.push([
					this.rooms[i].owner.nickname,
					this.rooms[i].owner.avatar,
					this.rooms[i].config,
					this.rooms[i]._num,
					this.rooms[i].key,
				]);
			}
			delete this.rooms[i]._num;
		}
		return roomlist;
	}

	getclientlist() {
		const clientlist = [];
		for (const i in this.clients) {
			clientlist.push([
				this.clients[i].nickname,
				this.clients[i].avatar,
				!this.clients[i].room,
				this.clients[i].status,
				this.clients[i].wsid,
				this.clients[i].onlineKey,
			]);
		}
		return clientlist;
	}

	updaterooms() {
		const roomlist = this.getroomlist();
		const clientlist = this.getclientlist();
		for (const i in this.clients) {
			if (!this.clients[i].room) {
				this.clients[i].sendl("updaterooms", roomlist, clientlist);
			}
		}
	}

	updateclients() {
		const clientlist = this.getclientlist();
		for (const i in this.clients) {
			if (!this.clients[i].room) {
				this.clients[i].sendl("updateclients", clientlist);
			}
		}
	}

	checkevents() {
		if (this.events.length) {
			const time = new Date().getTime();
			for (let i = 0; i < this.events.length; i++) {
				if (this.events[i].utc <= time) {
					this.events.splice(i--, 1);
				}
			}
		}
		return this.events;
	}

	updateevents() {
		this.checkevents();
		for (const i in this.clients) {
			if (!this.clients[i].room) {
				this.clients[i].sendl("updateevents", this.events);
			}
		}
	}

	// ── 连接 / 消息 / 断开 ─────────────────────────────────────────

	async fetch(request) {
		const upgrade = request.headers.get("Upgrade") || "";
		if (upgrade.toLowerCase() !== "websocket") {
			return new Response("Expected websocket", { status: 426 });
		}
		const ip = request.headers.get("CF-Connecting-IP") || "unknown";
		const pair = new WebSocketPair();
		const server = pair[1];
		this.onConnection(server, ip);
		return new Response(null, { status: 101, webSocket: pair[0] });
	}

	onConnection(ws, ip) {
		const self = this;
		ws.accept();

		// 让 CF WebSocket 具备原版 ws 对象的接口（sendl / close 语义一致）
		ws._ip = typeof ip === "string" && ip.indexOf("::ffff:") === 0 ? ip.slice(7) : ip;
		ws.sendl = function (...args) {
			self.sendl(ws, ...args);
		};

		if (this.bannedIps.indexOf(ws._ip) != -1) {
			ws.sendl("denied", "banned");
			setTimeout(() => {
				try {
					ws.close();
				} catch (e) {}
			}, 500);
			return;
		}

		// 5 秒内未发送 key 消息则断开（与 lan-server.js 保持一致；手机网络/冷启动 2 秒容易误杀）
		ws.keyCheck = setTimeout(() => {
			ws.sendl("denied", "key");
			setTimeout(() => {
				try {
					ws.close();
				} catch (e) {}
			}, 500);
		}, 5000);

		ws.wsid = this.getid();
		this.clients[ws.wsid] = ws;

		ws.sendl("roomlist", this.getroomlist(), this.checkevents(), this.getclientlist(), ws.wsid);

		// 心跳：60 秒一拍，无回应则判定断线
		ws.heartbeat = setInterval(() => {
			if (ws.beat) {
				try {
					ws.close();
				} catch (e) {}
				clearInterval(ws.heartbeat);
			} else {
				ws.beat = true;
				try {
					ws.send("heartbeat");
				} catch (e) {
					try {
						ws.close();
					} catch (e2) {}
				}
			}
		}, 60000);

		ws.addEventListener("message", ev => {
			let msg = ev.data;
			if (typeof msg !== "string") {
				try {
					msg = new TextDecoder().decode(msg);
				} catch (e) {
					return;
				}
			}
			self.onMessage(ws, msg);
		});

		ws.addEventListener("close", () => {
			clearInterval(ws.heartbeat);
			clearTimeout(ws.keyCheck);
			self.onClose(ws);
		});

		ws.addEventListener("error", () => {
			try {
				ws.close();
			} catch (e) {}
		});
	}

	onMessage(ws, message) {
		if (!this.clients[ws.wsid]) return;
		if (message == "heartbeat") {
			ws.beat = false;
			return;
		}
		// 已进房的成员：所有消息原样转发给房主
		if (ws.owner) {
			ws.owner.sendl("onmessage", ws.wsid, message);
			return;
		}
		let arr;
		try {
			arr = JSON.parse(message);
			if (!Array.isArray(arr)) {
				throw "err";
			}
		} catch (e) {
			// 非法消息直接忽略（与游戏原版服务端 / lan-server.js 一致），不要回 denied banned 误伤客户端
			return;
		}
		if (arr.shift() == "server") {
			const type = arr.shift();
			if (this.messages[type]) {
				this.messages[type].apply(ws, arr);
			}
		}
	}

	onClose(ws) {
		for (let i = 0; i < this.rooms.length; i++) {
			if (this.rooms[i].owner == ws) {
				for (const j in this.clients) {
					if (this.clients[j].room == this.rooms[i] && this.clients[j] != ws) {
						this.clients[j].sendl("selfclose");
					}
				}
				this.rooms.splice(i--, 1);
			}
		}
		if (this.clients[ws.wsid]) {
			if (ws.owner) {
				ws.owner.sendl("onclose", ws.wsid);
			}
			delete this.clients[ws.wsid];
		}
		if (ws.room) {
			this.updaterooms();
		} else {
			this.updateclients();
		}
	}
}
