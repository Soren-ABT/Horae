import { ProcedureDefinitionSchema } from '../../contracts/src/procedures.js';

/** Candidate definitions: callers still propose, test and publish through ProcedureAuthority. */
export function statisticsProcedure(environmentHash: string, sourceHash: string) {
  return ProcedureDefinitionSchema.parse({
    executor: 'OBJECT_TRANSFORM',
    key: 'numeric-records-recompute',
    title: '核对数值记录并重算统计量',
    conditions: [{ name: 'format', value: 'numeric-records-v1' }],
    exclusions: [],
    inputs: [
      {
        name: 'records',
        description: 'Current {quantity,unit,records:[{id,value}]} JSON; IDs must be unique',
      },
    ],
    parameters: [
      { name: 'quantity', type: 'string', required: true },
      { name: 'unit', type: 'string', required: true },
      { name: 'metric', type: 'string', required: true },
    ],
    output:
      'One result per requested ID. Values remain bound to quantity, unit and the exact input version.',
    language: 'node',
    code: `import fs from 'node:fs';
const input=JSON.parse(fs.readFileSync('inputs.json','utf8'));
const source=input.inputs.find(i=>i.inputId==='records');
const data=JSON.parse(fs.readFileSync(source.path,'utf8'));
let items;
try {
  if(data.quantity!==input.parameters.quantity||data.unit!==input.parameters.unit) throw Error('QUANTITY_OR_UNIT_MISMATCH');
  if(!Array.isArray(data.records)||!data.records.length||new Set(data.records.map(r=>r.id)).size!==data.records.length||data.records.some(r=>typeof r.id!=='string'||typeof r.value!=='number'||!Number.isFinite(r.value))) throw Error('INVALID_RECORDS');
  const values=data.records.map(r=>r.value),sum=values.reduce((a,b)=>a+b,0),metric=input.parameters.metric;
  if(!['COUNT','SUM','MEAN','P95_NEAREST_RANK'].includes(metric)) throw Error('UNKNOWN_METRIC');
  const value=metric==='COUNT'?values.length:metric==='SUM'?sum:metric==='MEAN'?sum/values.length:[...values].sort((a,b)=>a-b)[Math.ceil(values.length*.95)-1];
  items=input.expectedItemIds.map(id=>({id,status:'ok',value:{value,metric,quantity:data.quantity,unit:data.unit,recordIds:data.records.map(r=>r.id),inputVersion:source.version}}));
} catch(error) {items=input.expectedItemIds.map(id=>({id,status:'error',error:error.message}));}
fs.writeFileSync(input.outputPath,JSON.stringify({items}));`,
    environmentHash,
    tools: ['objects.transform'],
    checks: ['COMPLETE_ITEM_IDS', 'ALL_ITEMS_OK'],
    sourceHashes: [sourceHash],
    checker: { kind: 'NUMERIC_RECORDS', version: 1, inputName: 'records', tolerance: 1e-9 },
  });
}

export function projectTestProcedure(
  environmentHash: string,
  sourceHash: string,
  argv: string[],
  exportPaths: string[] = [],
) {
  return ProcedureDefinitionSchema.parse({
    executor: 'WORKSPACE_RUN',
    key: 'project-test-check',
    title: '运行当前项目测试并核对退出结果',
    conditions: [{ name: 'testCommandReviewed', value: 'true' }],
    exclusions: [],
    inputs: [],
    parameters: [],
    output:
      'Execution receipt for this exact current workspace revision; exit zero and verified output capture are required.',
    language: 'node',
    code: JSON.stringify({ argv, exportPaths }),
    environmentHash,
    tools: ['workspace.run'],
    checks: ['EXIT_ZERO'],
    workspace: { argv, exportPaths },
    sourceHashes: [sourceHash],
    checker: { kind: 'WORKSPACE_COMMAND', version: 1 },
  });
}
