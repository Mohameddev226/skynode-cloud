import {
  Controller,
  Post,
  Get,
  Body,
  Query,
  Req,
  Res,
  UseGuards,
  HttpStatus,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiHeader, ApiBearerAuth } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { GraphqlGatewayService } from './graphql.service';
import { TenantApiGuard, ResolvedApiContext } from './guards/tenant-api.guard';

@ApiTags('Auto GraphQL API')
@ApiBearerAuth()
@Controller('projects/:identifier/graphql')
@UseGuards(TenantApiGuard)
export class GraphqlGatewayController {
  constructor(private readonly graphqlService: GraphqlGatewayService) {}

  private getApiContext(req: Request & { apiContext?: ResolvedApiContext }): ResolvedApiContext {
    return req.apiContext!;
  }

  @Get('schema')
  @ApiOperation({ summary: 'Inspect auto-generated GraphQL SDL schema for project tables' })
  @ApiHeader({ name: 'apikey', required: false })
  async getSchema(@Req() req: Request, @Query('schema') schema = 'public') {
    return this.graphqlService.getSchemaSdl(this.getApiContext(req), schema);
  }

  @Post()
  @ApiOperation({ summary: 'Execute GraphQL query or mutation with PostgreSQL RLS enforcement' })
  @ApiHeader({ name: 'apikey', required: false })
  @ApiHeader({ name: 'X-Tenant-ID', required: false })
  async executePost(
    @Req() req: Request,
    @Res() res: Response,
    @Query('schema') querySchema: string | undefined,
    @Body()
    body: {
      query: string;
      variables?: Record<string, any>;
      operationName?: string;
      schema?: string;
    },
  ) {
    const result = await this.graphqlService.executeGraphQL(this.getApiContext(req), {
      query: body?.query,
      variables: body?.variables,
      operationName: body?.operationName,
      schema: body?.schema || querySchema || 'public',
    });

    return res.status(HttpStatus.OK).json(result);
  }

  @Get()
  @ApiOperation({ summary: 'Execute GraphQL query via GET with query parameters (queries only; mutations need POST)' })
  @ApiHeader({ name: 'apikey', required: false })
  @ApiHeader({ name: 'X-Tenant-ID', required: false })
  async executeGet(
    @Req() req: Request,
    @Res() res: Response,
    @Query('query') query: string,
    @Query('variables') variablesRaw: string | undefined,
    @Query('operationName') operationName: string | undefined,
    @Query('schema') schema = 'public',
  ) {
    let variables: Record<string, any> | undefined;
    if (variablesRaw) {
      try {
        variables = JSON.parse(variablesRaw);
      } catch {
        return res.status(HttpStatus.BAD_REQUEST).json({
          errors: [{ message: 'Invalid JSON in variables query parameter' }],
        });
      }
    }

    // GET is for queries only (GraphQL over HTTP): mutations are refused with 405.
    const result = await this.graphqlService.executeGraphQL(
      this.getApiContext(req),
      {
        query,
        variables,
        operationName,
        schema,
      },
      { allowMutations: false },
    );

    return res.status(HttpStatus.OK).json(result);
  }
}
