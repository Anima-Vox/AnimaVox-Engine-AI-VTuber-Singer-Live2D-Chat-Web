// PM2（只在 Linux 云服务器用）：让后端常驻、崩溃自动重启、开机自启。
// 在仓库根目录执行：pm2 start deploy/ecosystem.config.cjs && pm2 save
const path = require('node:path');

module.exports = {
  apps: [
    {
      name: 'animavox-backend',
      cwd: path.resolve(__dirname, '../backend'),
      script: 'npm',
      args: 'run start',
      // 这两项优先于 backend/.env
      env: { NODE_ENV: 'production', HOST: '127.0.0.1' },
      max_memory_restart: '400M',
      time: true,
    },
  ],
};
