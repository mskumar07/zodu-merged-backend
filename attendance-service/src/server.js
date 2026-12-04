const { PORT } = require('./config');
const expressApp = require('./express-app');
const { logger } = require('./utils/logger');
const leaveBalanceJob = require('./jobs/leave-balance-job');

const StartServer = async () => {
  expressApp.listen(PORT, () => {
    logger.info(`App is listening to ${PORT}`);
  });

  // The daily leave balance job (rollover, carry forward, repairs): see jobs/leave-balance-job.js.
  leaveBalanceJob.start();

  process.on('uncaughtException', async (err) => {
    logger.error(err);
    process.exit(1);
  });
};

StartServer().then(() => {
  logger.info('server is up');
});

module.exports = StartServer;
