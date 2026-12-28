// Small local bridge between the website and Discord. Uses Node 22+ built-ins only.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

function loadEnv() {
  const file = path.join(__dirname, '.env');
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (match && !process.env[match[1]]) process.env[match[1]] = match[2].replace(/^['"]|['"]$/g, '');
  }
}
loadEnv();

const token = process.env.DISCORD_BOT_TOKEN;
const guildId = process.env.DISCORD_GUILD_ID || '1338138399856656519';
const port = Number(process.env.PORT || 3000);
const members = new Map();
let roles = [];
let guildName = 'Подключаем Discord…';
let guildDescription = '';
let lastUpdate = null;
let gateway;
let heartbeat;
let widgetData = null;

function memberFrom(member, presence) {
  const user = member.user || {};
  const id = user.id || member.user_id;
  if (!id) return null;
  const p = presence || member.presence || {};
  const gameList = p.activities || [];
  const activity = gameList.find(a => a.type === 0) || gameList[0];
  return {
    id,
    name: user.global_name || user.username || id,
    username: user.username || '',
    avatar: user.avatar ? `https://cdn.discordapp.com/avatars/${id}/${user.avatar}.png?size=96` : null,
    bot: !!user.bot,
    status: p.status || 'offline',
    activity: activity ? (activity.name === 'Custom Status' ? (activity.state || '') : activity.name) : '',
    roles: member.roles || []
  };
}

function applyGuild(guild) {
  if (!guild || (guildId && guild.id !== guildId)) return;
  guildName = guild.name || guildName;
  guildDescription = guild.description || '';
  if (guild.roles) roles = guild.roles.map(r => ({ id:r.id, name:r.name, color:r.color || 0, position:r.position, members:0 })).filter(r => r.name !== '@everyone');
  for (const m of guild.members || []) {
    const item = memberFrom(m);
    if (item) members.set(item.id, item);
  }
  for (const p of guild.presences || []) {
    const old = members.get(p.user?.id);
    const next = memberFrom(old || {user:p.user,roles:[]}, p);
    if (next) members.set(next.id, {...old, ...next});
  }
  if (guild.member_count) guild.memberCount = guild.member_count;
  lastUpdate = new Date().toISOString();
}

function sendGateway(op, d) {
  if (gateway?.readyState === WebSocket.OPEN) gateway.send(JSON.stringify({op,d}));
}
function connectGateway() {
  if (!token || !guildId) return;
  gateway = new WebSocket('wss://gateway.discord.gg/?v=10&encoding=json');
  gateway.addEventListener('message', async event => {
    let packet;
    try { packet = JSON.parse(event.data); } catch { return; }
    if (packet.op === 10) {
      clearInterval(heartbeat);
      heartbeat = setInterval(() => sendGateway(1, packet.s ?? null), packet.d.heartbeat_interval);
      sendGateway(2, {token, intents: 1 | 2 | 256, properties: {$os:'windows', $browser:'server-list-site', $device:'server-list-site'}});
      return;
    }
    if (packet.op === 0) {
      const d = packet.d;
      if (packet.t === 'READY') {
        const guild = d.guilds?.find(g => g.id === guildId);
        if (guild) guildName = guild.name || guildName;
        sendGateway(8, {guild_id:guildId, query:'', limit:0, presences:true});
        refreshGuild();
      } else if (packet.t === 'GUILD_CREATE') applyGuild(d);
      else if (packet.t === 'GUILD_MEMBERS_CHUNK' && d.guild_id === guildId) {
        for (const m of d.members || []) { const item=memberFrom(m); if(item) members.set(item.id,item); }
        for (const p of d.presences || []) { const old=members.get(p.user?.id); const next=memberFrom(old||{user:p.user,roles:[]},p); if(next) members.set(next.id,{...old,...next}); }
        lastUpdate = new Date().toISOString();
      } else if (packet.t === 'PRESENCE_UPDATE' && d.guild_id === guildId) {
        const old=members.get(d.user?.id); const next=memberFrom(old||{user:d.user,roles:[]},d); if(next) members.set(next.id,{...old,...next}); lastUpdate=new Date().toISOString();
      } else if (packet.t === 'GUILD_MEMBER_ADD' && d.guild_id === guildId) { const item=memberFrom(d); if(item) members.set(item.id,item); lastUpdate=new Date().toISOString(); }
      else if (packet.t === 'GUILD_MEMBER_REMOVE' && d.guild_id === guildId) { members.delete(d.user?.id); lastUpdate=new Date().toISOString(); }
      else if (packet.t === 'GUILD_MEMBER_UPDATE' && d.guild_id === guildId) { const old=members.get(d.user?.id); const item=memberFrom({...old,...d,user:d.user||old?.user}); if(item) members.set(item.id,{...old,...item}); }
    }
    if (packet.op === 7 || packet.op === 9) setTimeout(connectGateway, 1500);
  });
  gateway.addEventListener('close', () => { clearInterval(heartbeat); setTimeout(connectGateway, 3000); });
  gateway.addEventListener('error', () => console.error('Discord Gateway connection error. Check token and privileged intents.'));
}

async function refreshGuild() {
  if (!token || !guildId) return;
  try {
    const response = await fetch(`https://discord.com/api/v10/guilds/${guildId}?with_counts=true`, {headers:{Authorization:`Bot ${token}`}});
    if (!response.ok) throw new Error(`Discord returned ${response.status}`);
    const guild = await response.json();
    applyGuild(guild);
    let after = '0';
    for (let page=0; page<100; page++) {
      const res = await fetch(`https://discord.com/api/v10/guilds/${guildId}/members?limit=1000&after=${after}`, {headers:{Authorization:`Bot ${token}`} });
      if (!res.ok) throw new Error(`Member list returned ${res.status}`);
      const rows = await res.json();
      for (const m of rows) { const item=memberFrom(m); if(item) members.set(item.id,{...members.get(item.id),...item}); }
      if (rows.length < 1000) break;
      after = rows[rows.length-1].user.id;
    }
    roles = (guild.roles || []).map(r=>({id:r.id,name:r.name,color:r.color||0,position:r.position,members:0})).filter(r=>r.name!=='@everyone');
    const counts = new Map();
    for (const m of members.values()) for (const rid of m.roles || []) counts.set(rid,(counts.get(rid)||0)+1);
    roles = roles.map(r=>({...r,members:counts.get(r.id)||0}));
    guildName = guild.name || guildName;
    guildDescription = guild.description || '';
    lastUpdate = new Date().toISOString();
  } catch (error) { console.error('Discord sync:', error.message); }
}

async function refreshWidget() {
  if (!guildId) return;
  try {
    const response = await fetch(`https://discord.com/api/v10/guilds/${guildId}/widget.json`);
    if (!response.ok) throw new Error(`Discord widget returned ${response.status}; enable Server Widget in server settings.`);
    const widget = await response.json();
    guildName = widget.name || guildName;
    widgetData = {
      onlineCount: widget.presence_count || 0,
      members: (widget.members || []).map(m => ({
        id:m.id,
        name:m.username || 'Discord участник',
        username:m.username || '',
        avatar:m.avatar_url || null,
        bot:false,
        status:m.status || 'online',
        activity:m.activity?.name || '',
        roles:[]
      }))
    };
    lastUpdate = new Date().toISOString();
  } catch (error) { console.error('Discord widget:', error.message); }
}

function snapshot() {
  const list=[...members.values()].sort((a,b)=>a.name.localeCompare(b.name,'ru'));
  if (!token && widgetData) return {connected:true,mode:'widget',name:guildName,description:'',memberCount:null,onlineCount:widgetData.onlineCount,roles:[],members:widgetData.members,updatedAt:lastUpdate};
  return {connected:!!token&&!!guildId&&lastUpdate!==null,mode:'bot',name:guildName,description:guildDescription,memberCount:list.length,onlineCount:list.filter(m=>m.status!=='offline').length,roles, members:list,updatedAt:lastUpdate};
}

const server = http.createServer((req,res) => {
  const url = new URL(req.url, `http://${req.headers.host||'localhost'}`);
  if (url.pathname === '/api/server') {
    res.writeHead(200, {'content-type':'application/json; charset=utf-8','cache-control':'no-store'});
    return res.end(JSON.stringify(snapshot()));
  }
  const requested = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname.slice(1));
  const file = path.resolve(__dirname, requested);
  if (!file.startsWith(path.resolve(__dirname)+path.sep)) { res.writeHead(403); return res.end('Forbidden'); }
  fs.readFile(file,(err,data)=>{
    if(err){res.writeHead(404);return res.end('Not found');}
    const type=file.endsWith('.html')?'text/html; charset=utf-8':file.endsWith('.js')?'text/javascript; charset=utf-8':'application/octet-stream';
    res.writeHead(200,{'content-type':type});res.end(data);
  });
});
server.listen(port,'0.0.0.0',()=>console.log(`Website listening on port ${port}`));
if (guildId) {
  if (token) { connectGateway(); refreshGuild(); setInterval(refreshGuild, 60_000); }
  else console.log('Discord live data is shown through the official widget in index.html.');
} else console.log('No Discord server ID configured.');
