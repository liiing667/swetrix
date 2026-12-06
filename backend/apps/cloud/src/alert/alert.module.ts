import { Module } from '@nestjs/common'
import { TypeOrmModule } from '@nestjs/typeorm'

import { ProjectModule } from '../project/project.module'
import { AppLoggerModule } from '../logger/logger.module'
import { UserModule } from '../user/user.module'
import { NotificationChannelModule } from '../notification-channel/notification-channel.module'
import { AlertService } from './alert.service'
import { Alert } from './entity/alert.entity'
import { AlertIncident } from './entity/alert-incident.entity'
import { AlertEvent } from './entity/alert-event.entity'
import { AlertNotificationRecord } from './entity/alert-notification-record.entity'
import { AlertLifecycleService } from './lifecycle/alert-lifecycle.service'
import { AlertController } from './alert.controller'

@Module({
  imports: [
    TypeOrmModule.forFeature([
      Alert,
      AlertIncident,
      AlertEvent,
      AlertNotificationRecord,
    ]),
    ProjectModule,
    AppLoggerModule,
    UserModule,
    NotificationChannelModule,
  ],
  providers: [AlertService, AlertLifecycleService],
  exports: [AlertService, AlertLifecycleService],
  controllers: [AlertController],
})
export class AlertModule {}
