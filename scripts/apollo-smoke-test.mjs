import { ApolloClient } from '../src/lib/apollo-client.mjs';
import { createConfig } from '../src/config.mjs';

const config = createConfig();
if (!config.apollo.apiKey) throw new Error('APOLLO_API_KEY 未配置');
const apollo = new ApolloClient(config.apollo);
const organization = await apollo.enrichOrganization('apollo.io');
console.log(JSON.stringify({
  ok: Boolean(organization?.id),
  organization: organization ? {
    id: organization.id,
    name: organization.name,
    domain: organization.domain,
    country: organization.country,
  } : null,
}, null, 2));
