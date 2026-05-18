import AnthropicBedrock from '@anthropic-ai/bedrock-sdk';

// Bearer token (AWS_BEARER_TOKEN_BEDROCK) ile test
const regions = [
  { region: 'us-east-1',   model: 'us.anthropic.claude-sonnet-4-5-20250929-v1:0' },
  { region: 'us-east-1',   model: 'us.anthropic.claude-3-5-haiku-20241022-v1:0' },
  { region: 'eu-north-1',  model: 'eu.anthropic.claude-sonnet-4-5-20250929-v1:0' },
  { region: 'eu-north-1',  model: 'eu.anthropic.claude-3-5-haiku-20241022-v1:0' },
  { region: 'eu-central-1', model: 'eu.anthropic.claude-sonnet-4-5-20250929-v1:0' },
];

for (const { region, model } of regions) {
  const client = new AnthropicBedrock({ awsRegion: region });
  try {
    const r = await client.messages.create({ model, max_tokens: 20, messages: [{ role: 'user', content: 'say hi' }] });
    console.log('OK   :', region, model, '->', r.content[0]?.text);
  } catch (e) {
    console.log('FAIL :', region, '->', e.message.slice(0, 100));
  }
}

