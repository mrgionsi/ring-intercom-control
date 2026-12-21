import { createApp } from './app.js';
import { config } from './config.js';
import { startDingNotifications } from './dingNotifications.js';
import { logger } from './logger.js';

const app = await createApp();

app.listen(config.PORT, () => {
  logger.info(`Backend listening on http://localhost:${config.PORT}`);
  logger.debug(`Log level: ${logger.level}, NODE_ENV: ${config.NODE_ENV}`);
  startDingNotifications();
});
