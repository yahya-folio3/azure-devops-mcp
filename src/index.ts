#!/usr/bin/env node

// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import * as azdev from "azure-devops-node-api";
import yargs from "yargs";
import { hideBin } from "yargs/helpers";

import { createAuthenticator } from "./auth.js";
import { getOrgTenant } from "./org-tenants.js";
import { configurePrompts } from "./prompts.js";
import { configureAllTools } from "./tools.js";
import { UserAgentComposer } from "./useragent.js";
import { packageVersion } from "./version.js";
import { DomainsManager } from "./shared/domains.js";

import { Request, Response } from "express";

function isGitHubCodespaceEnv(): boolean {
  return process.env.CODESPACES === "true" && !!process.env.CODESPACE_NAME;
}

const defaultAuthenticationType = isGitHubCodespaceEnv() ? "azcli" : "interactive";

// Parse command line arguments using yargs
/******* UNCOMMENT BELOW IF RUNNING THE SERVER USING 'STDIO' *******/

// const argv = yargs(hideBin(process.argv))
//   .scriptName("mcp-server-azuredevops")
//   .usage("Usage: $0 <organization> [options]")
//   .version(packageVersion)
//   .command("$0 <organization> [options]", "Azure DevOps MCP Server", (yargs) => {
//     yargs.positional("organization", {
//       describe: "Azure DevOps organization name",
//       type: "string",
//       demandOption: true,
//     });
//   })
//   .option("domains", {
//     alias: "d",
//     describe: "Domain(s) to enable: 'all' for everything, or specific domains like 'repositories builds work'. Defaults to 'all'.",
//     type: "string",
//     array: true,
//     default: "all",
//   })
//   .option("authentication", {
//     alias: "a",
//     describe: "Type of authentication to use. Supported values are 'interactive', 'azcli' and 'env' (default: 'interactive')",
//     type: "string",
//     choices: ["interactive", "azcli", "env", "pat"],
//     default: defaultAuthenticationType,
//   })
//   .option("tenant", {
//     alias: "t",
//     describe: "Azure tenant ID (optional, applied when using 'interactive' and 'azcli' type of authentication)",
//     type: "string",
//   })
//   .help()
//   .parseSync();

const argv = yargs(hideBin(process.argv))
  .scriptName("mcp-server-azuredevops")
  .usage("Usage: $0 <organization> [options]")
  .version(packageVersion)
  .command("$0 <organization> [options]", "Azure DevOps MCP Server", (yargs) => {
    yargs.positional("organization", {
      describe: "Azure DevOps organization name",
      type: "string",
      demandOption: true,
    });
  })
  .option("domains", {
    alias: "d",
    describe: "Domain(s) to enable: 'all' for everything, or specific domains like 'repositories builds work'. Defaults to 'all'.",
    type: "string",
    array: true,
    default: "all",
  })
  .option("authentication", {
    alias: "a",
    describe: "Type of authentication to use. Supported values are 'interactive', 'azcli' and 'env' (default: 'interactive')",
    type: "string",
    choices: ["interactive", "azcli", "env", "pat"],
    default: defaultAuthenticationType,
  })
  .option("tenant", {
    alias: "t",
    describe: "Azure tenant ID (optional, applied when using 'interactive' and 'azcli' type of authentication)",
    type: "string",
  })
  .option("transport", {
    describe: "Transport to use: 'stdio' or 'http'",
    type: "string",
    choices: ["stdio", "http"],
    default: "stdio",
  })
  .option("port", {
    describe: "HTTP port (used when --transport=http)",
    type: "number",
    default: 3002,
  })
  .help()
  .parseSync();

export const orgName = argv.organization as string;
const orgUrl = "https://dev.azure.com/" + orgName;

const domainsManager = new DomainsManager(argv.domains);
export const enabledDomains = domainsManager.getEnabledDomains();

function getAzureDevOpsClient(getAzureDevOpsToken: () => Promise<string>, userAgentComposer: UserAgentComposer): () => Promise<azdev.WebApi> {
  return async () => {
    const accessToken = await getAzureDevOpsToken();
    const authHandler = process.env.AZDO_AUTH_MODE === "pat" ? azdev.getPersonalAccessTokenHandler(accessToken) : azdev.getBearerHandler(accessToken);
    const connection = new azdev.WebApi(orgUrl, authHandler, undefined, {
      productName: "AzureDevOps.MCP",
      productVersion: packageVersion,
      userAgent: userAgentComposer.userAgent,
    });
    return connection;
  };
}

async function main() {
  const serverFactory = () => {
    const server = new McpServer({
      name: "Azure DevOps MCP Server",
      version: packageVersion,
    });

    const userAgentComposer = new UserAgentComposer(packageVersion);
    server.server.oninitialized = () => {
      userAgentComposer.appendMcpClientInfo(server.server.getClientVersion());
    };

    return { server, userAgentComposer };
  };

  if (argv.transport === "http") {
    const { default: express } = await import("express");
    const { randomUUID } = await import("node:crypto");
    const { StreamableHTTPServerTransport } = await import("@modelcontextprotocol/sdk/server/streamableHttp.js");
    const { isInitializeRequest } = await import("@modelcontextprotocol/sdk/types.js");

    const app = express();
    app.use(express.json());

    const transports: Record<string, InstanceType<typeof StreamableHTTPServerTransport>> = {};

    app.post("/mcp", async (req: Request, res: Response) => {
      const sessionId = req.headers["mcp-session-id"] as string | undefined;
      let transport: InstanceType<typeof StreamableHTTPServerTransport> | undefined = sessionId ? transports[sessionId] : undefined;

      if (!transport && !sessionId && isInitializeRequest(req.body)) {
        transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (sid) => {
            transports[sid] = transport!;
          },
          // Consider enabling for local dev:
          // enableDnsRebindingProtection: true,
          // allowedHosts: ["127.0.0.1"],
        });

        transport.onclose = () => {
          const sid = transport?.sessionId;
          if (sid) delete transports[sid];
        };

        const { server, userAgentComposer } = serverFactory();

        const tenantId = (await getOrgTenant(orgName)) ?? argv.tenant;
        const authenticator = createAuthenticator(argv.authentication, tenantId);
        process.env.AZDO_AUTH_MODE = argv.authentication;

        configurePrompts(server);
        configureAllTools(server, authenticator, getAzureDevOpsClient(authenticator, userAgentComposer), () => userAgentComposer.userAgent, enabledDomains);

        await server.connect(transport);
      } else if (!transport) {
        res.status(400).json({
          jsonrpc: "2.0",
          error: { code: -32000, message: "Bad Request: No valid session ID provided" },
          id: null,
        });
        return;
      }

      await transport.handleRequest(req, res, req.body);
    });

    const handleSessionRequest = async (req: Request, res: Response) => {
      const sessionId = req.headers["mcp-session-id"] as string | undefined;
      if (!sessionId || !transports[sessionId]) {
        res.status(400).send("Invalid or missing session ID");
        return;
      }
      const transport = transports[sessionId];
      await transport.handleRequest(req, res);
    };

    app.get("/mcp", handleSessionRequest);
    app.delete("/mcp", handleSessionRequest);

    const port = Number(process.env.PORT || 3002);
    app.listen(port, () => {
      // eslint-disable-next-line no-console
      console.log(`Azure DevOps MCP server over Streamable HTTP listening on http://localhost:${port}/mcp`);
    });
    return;
  }

  const { server, userAgentComposer } = serverFactory();

  const tenantId = (await getOrgTenant(orgName)) ?? argv.tenant;
  const authenticator = createAuthenticator(argv.authentication, tenantId);
  process.env.AZDO_AUTH_MODE = argv.authentication;

  configurePrompts(server);
  configureAllTools(server, authenticator, getAzureDevOpsClient(authenticator, userAgentComposer), () => userAgentComposer.userAgent, enabledDomains);

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

/* STDIO Transport Type */
// async function main() {
//   const server = new McpServer({
//     name: "Azure DevOps MCP Server",
//     version: packageVersion,
//   });

//   const userAgentComposer = new UserAgentComposer(packageVersion);
//   server.server.oninitialized = () => {
//     userAgentComposer.appendMcpClientInfo(server.server.getClientVersion());
//   };
//   const tenantId = (await getOrgTenant(orgName)) ?? argv.tenant;
//   const authenticator = createAuthenticator(argv.authentication, tenantId);

//   process.env.AZDO_AUTH_MODE = argv.authentication;

//   configurePrompts(server);

//   configureAllTools(server, authenticator, getAzureDevOpsClient(authenticator, userAgentComposer), () => userAgentComposer.userAgent, enabledDomains);

//   const transport = new StdioServerTransport();
//   await server.connect(transport);
// }

main().catch((error) => {
  console.error("Fatal error in main():", error);
  process.exit(1);
});
