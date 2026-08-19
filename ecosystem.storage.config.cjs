module.exports = {
  apps: [
    {
      name: "StorageGuardian",
      script: "dist/storage-guardian.js",
      cwd: __dirname,
      instances: 1,
      exec_mode: "fork",
      autorestart: true,
      restart_delay: 5000,
      max_restarts: 10,
      time: true,
      env: {
        NODE_ENV: "production",
      },
    },
  ],
};
