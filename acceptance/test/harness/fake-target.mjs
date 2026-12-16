export const foreignArns = (arns, account) => arns.filter((a) => (a ?? '').split(':')[4] !== account).length;
export const loadTarget = (name) => ({
  converted: false,
  target: {
    name, schemaVersion: 2,
    greenlight: { url: 'https://gl.example.org', admin: { emailEnv: 'E', passwordEnv: 'P' } },
    bbbApi: { url: 'https://bbb.example.org/bigbluebutton/api', secret: { env: 'S' } },
    aws: { account: '111122223333', region: 'eu-central-1' },
    network: { admit: [{ securityGroupId: 'sg-1', protocol: 'tcp', fromPort: 443, toPort: 443, description: 'x' }] },
    hosts: process.env.NO_HOSTS ? undefined : { ec2Filter: [{ name: 'tag:bbb:stage', values: ['h'] }], ecsClusters: ['bbb-h'] },
    load: { maxTasks: 40 },
  },
});
