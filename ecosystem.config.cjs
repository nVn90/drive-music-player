module.exports = {
  apps: [
    {
      name: 'drive-music-player',
      script: './server/dist/server.js',
      // Safe default for in-memory store. Change to 'cluster' if using Redis.
      exec_mode: 'fork',
      instances: 1,
      autorestart: true,
      watch: false,
      max_memory_restart: '512M',
      env: {
        NODE_ENV: 'production',
        PORT: 3000
      },
      // Environment variables that PM2 should pass through from .env
      env_production: {
        NODE_ENV: 'production'
      }
    }
  ]
};
