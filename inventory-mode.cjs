'use strict';
// A frozen or future segment journey must never be mutated by a whole-trip writer.
function assertLegacyWritable(parent){
 if(parent && ((parent.inventorySchemaVersion!=null && parent.inventorySchemaVersion!==1)|| (parent.segmentInventoryEnabled!=null && parent.segmentInventoryEnabled!==false)||parent.inventoryMigrationState!=null))throw Error('Journey inventory migration: whole-trip writer blocked');
}
module.exports={assertLegacyWritable};
