module.exports = {
  apps: [
    {
      name: "qindom",
      script: "src/index.js",

      // Pin the Node version explicitly — PM2 otherwise resolves a bare
      // "node" via PATH, which on this box finds the system apt-installed
      // v18.19.1 before nvm's v22.21.0. sharp (and other deps) require
      // Node >=20, so under v18 sharp's native binding fails to load and
      // the app crash-loops (this caused the 2026-09-19 Bad Gateway outage).
      interpreter: "/home/ubuntu/.nvm/versions/node/v22.21.0/bin/node",

      // Restart on crash
      autorestart: true,

      // Prevent infinite restart loops
      max_restarts: 10,
      min_uptime: "10s",

      // Logs. Rotation/retention of these two files is pm2-logrotate's job (a PM2 module configured
      // on the box with `pm2 set pm2-logrotate:*`); ecosystem files can't set it. qindom's own request
      // logs (qindom-request-tree/index.<date>.*) are deleted after 7 days by the app (LogRetention.ts).
      out_file: "/home/ubuntu/.pm2/logs/qindom.out.log",
      error_file: "/home/ubuntu/.pm2/logs/qindom.err.log",
      log_date_format: "YYYY-MM-DD HH:mm:ss",

      // Default (fallback)
      env: {
        NODE_ENV: "dev"
      },

      // Production
      env_prd: {
        NODE_ENV: "prd"
      }
    }
  ]
};
