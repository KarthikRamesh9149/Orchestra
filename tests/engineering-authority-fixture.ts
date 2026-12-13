// Supply independent live parent rows to the real authorization resolver.
// Existing tests own the stale projection returned by the domain query.
export function engineeringFixture(models:Record<string,any>,orgId:string) {
  const revoked = new Set<string>();
  const db:Record<string,any> = {
    ...models,
    projectMember:{ findFirst:async()=>({projectRole:"manager",project:{orgId}}) },
    project:{...models.project,findFirst:async()=>({name:"Project",description:null}),findUnique:async()=>({orgId})},
    $transaction:(fn:(tx:unknown)=>unknown)=>fn(db)
  };
  for (const name of ["gitHubEngineeringEvidence","agentRun","engineeringEvidenceItem","fdeReadinessFinding",
      "fdeRationaleTrace","fdeDecisionEngineeringLink","decisionRecord","engineeringEvidenceManualEntry"]) {
    const model = models[name];
    if (!model) continue;
    db[name] = {...model,findMany:async (options:any) => {
      const {where,select} = options ?? {};
      if ((!select && name !== "agentRun") || !Array.isArray(where?.id?.in)) return model.findMany(options);
      const ids:string[] = where.id.in.filter((id:string)=>!revoked.has(id));
      let rows:any[] = name==="fdeRationaleTrace"
        ? [await model.findFirst({where})].filter(Boolean) : await model.findMany(options);
      if (name==="gitHubEngineeringEvidence") {
        const registry = await models.engineeringEvidenceItem.findMany({});
        const originals = registry.filter((row:any)=>row.metadataJson?.githubEvidenceId).map((row:any)=>({
          id:row.metadataJson.githubEvidenceId,providerId:row.providerRawId,updatedAt:row.updatedAt,
          repositoryLinkId:row.repositoryLinkId,repositoryOwner:row.repositoryOwner,repositoryName:row.repositoryName,
          sha:row.sha,status:row.status,installationId:"i",repositoryId:"r",
          repository:{installationId:"i"},repositoryLink:{installationId:"i",repositoryId:"r"}
        }));
        rows = [...rows,...originals];
      }
      if (name==="decisionRecord" && ids.some(id=>!rows.some(row=>row.id===id))) {
        rows = [...rows,await model.findFirst({where:{id:ids[0]}})].filter(Boolean);
      }
      if (!select) return rows.filter(row=>ids.includes(row.id));
      return rows.filter(row=>ids.includes(row.id))
        .map(row=>Object.fromEntries(Object.keys(select).map(field=>[field,row[field]])));
    }};
  }
  return {db,revoked};
}
