import { Module } from '@nestjs/common';
import { DatabaseStudioController } from './database-studio.controller';
import { DatabaseStudioService } from './database-studio.service';
import { DatabaseAdvancedService } from './database-advanced.service';
import { ProjectConnectionManager } from './project-connection.manager';
import { SqlEditorService } from './sql-editor/sql-editor.service';
import { ProjectsModule } from '../projects/projects.module';
import { AuthModule } from '../auth/auth.module';

@Module({
  imports: [ProjectsModule, AuthModule],
  controllers: [DatabaseStudioController],
  providers: [DatabaseStudioService, DatabaseAdvancedService, ProjectConnectionManager, SqlEditorService],
  exports: [DatabaseStudioService, DatabaseAdvancedService, ProjectConnectionManager],
})
export class DatabaseStudioModule {}
