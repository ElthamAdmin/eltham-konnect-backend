const History=require("../models/PointsHistory");
module.exports=async function savePointsChange(customer,before,action,req){
  const after=Number(customer.pointsBalance);
  if(!Number.isSafeInteger(after)||after<0||!Number.isSafeInteger(before)) throw Error("Invalid EK Points balance");
  if(after===before)return customer.save();
  const isNew=customer.isNew;
  const actor=req?.user?._id||req?.user?.id||"system";
  const reference="EK-"+new (require("mongoose").Types.ObjectId)().toString();
  return customer.constructor.db.transaction(async session=>{
    if(!isNew){
      const current=await customer.constructor.findById(customer._id).session(session);
      if(!current||Number(current.pointsBalance??0)!==before)throw Error("Points changed. Refresh the customer before retrying.");
    }
    await customer.save({session});
    await History.create([{
      customerEkonId:customer.ekonId,customerName:customer.name,action,reference,
      points:after-before,note:"Balance "+before+" to "+after+" / operator "+actor,
      date:new Date(Date.now()-18000000).toISOString().slice(0,10)
    }],{session});
    return customer;
  });
};
