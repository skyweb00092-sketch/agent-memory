import { authorizationServerMetadataHandler, metadataCorsHandler } from '@clerk/mcp-tools/next';

const handler = authorizationServerMetadataHandler();
const corsHandler = metadataCorsHandler();

export { handler as GET, corsHandler as OPTIONS };
