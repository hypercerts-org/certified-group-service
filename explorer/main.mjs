import { mountExplorer } from 'explorer/web/src/Explorer.tsx'
import spec from './openapi.json'

mountExplorer(document.getElementById('root'), {
  name: 'CGS',
  guide: 'https://docs.hypercerts.org/reference/services/certified-group-service',
  filename: 'cgs-openapi.json',
  servers: spec.servers.map(({ url, description }) => ({ url, label: description })),
  introduction: spec.info.description,
  spec,
})
