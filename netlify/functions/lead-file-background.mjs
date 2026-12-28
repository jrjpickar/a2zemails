import {createHostedHandler} from './ionos.mjs';

export default createHostedHandler(process.env,{leadFileWorker:true});
export const config={background:true};
