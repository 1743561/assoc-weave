// Only trusted provider configuration may opt into an experimental policy.
// All such policies are relaxed-association-only. Never infer this from the
// caller's query, model output, runtime recall settings or approved row text.
export const validAssociationPolicy=policy=>['legacy','r03g'].includes(policy);
export const experimentalAssociation=(policy,intent,openness)=>
  policy==='r03g'&&intent==='association'&&openness==='relaxed';
