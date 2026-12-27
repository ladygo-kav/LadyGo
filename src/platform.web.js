import { useRef } from 'react';
export const Alert = {
  alert(title, message, buttons) {
    if (typeof window==='undefined') return;
    const heading=String(title||'LadyGo'), body=message?String(message):'';
    if (!Array.isArray(buttons)||!buttons.length) { window.alert(body?heading+'\n\n'+body:heading); return; }
    const cancel=buttons.find(b=>b?.style==='cancel'), action=buttons.find(b=>b&&b!==cancel);
    if (!action) { window.alert(body?heading+'\n\n'+body:heading); cancel?.onPress?.(); return; }
    const accepted=window.confirm(heading+(body?'\n\n'+body:'')+'\n\nПодтвердить действие: «'+String(action.text||'Продолжить')+'»?');
    (accepted?action:cancel)?.onPress?.();
  }
};
const Accuracy=Object.freeze({Lowest:1,Low:2,Balanced:3,High:4,Highest:5,BestForNavigation:6});
async function currentPosition(options={}) {
  if(typeof navigator==='undefined'||!navigator.geolocation) throw new Error('Геолокация недоступна в этом браузере.');
  return new Promise((resolve,reject)=>navigator.geolocation.getCurrentPosition(p=>resolve({
    coords:{latitude:p.coords.latitude,longitude:p.coords.longitude,accuracy:p.coords.accuracy,altitude:p.coords.altitude,heading:p.coords.heading,speed:p.coords.speed},
    timestamp:p.timestamp
  }),e=>reject(new Error(e?.code===1?'Доступ к местоположению запрещён в браузере.':e?.code===3?'Не удалось определить местоположение: превышено время ожидания.':'Не удалось определить местоположение.')),{
    enableHighAccuracy:options.accuracy===Accuracy.High||options.accuracy===Accuracy.Highest,timeout:options.timeout||12000,maximumAge:options.maximumAge||0
  }));
}
export const Location={
  Accuracy,
  async getForegroundPermissionsAsync(){
    if(typeof navigator!=='undefined'&&navigator.permissions?.query)try{const p=await navigator.permissions.query({name:'geolocation'});return{status:p.state,granted:p.state==='granted',canAskAgain:p.state!=='denied'};}catch(_){}
    return{status:'undetermined',granted:false,canAskAgain:true};
  },
  async requestForegroundPermissionsAsync(){try{await currentPosition({accuracy:Accuracy.High});return{status:'granted',granted:true,canAskAgain:true};}catch(e){return{status:e?.message?.includes('запрещён')?'denied':'undetermined',granted:false,canAskAgain:true};}},
  getCurrentPositionAsync:currentPosition,
  async getLastKnownPositionAsync(){return null;},
  async watchPositionAsync(options={},callback){
    if(!navigator?.geolocation)throw new Error('Геолокация недоступна в этом браузере.');
    const id=navigator.geolocation.watchPosition(p=>callback({coords:{latitude:p.coords.latitude,longitude:p.coords.longitude,accuracy:p.coords.accuracy,heading:p.coords.heading,speed:p.coords.speed},timestamp:p.timestamp}),()=>{}, {enableHighAccuracy:true,maximumAge:options.timeInterval||0});
    return{remove(){navigator.geolocation.clearWatch(id);}};
  },
  async requestBackgroundPermissionsAsync(){return{status:'denied',granted:false,canAskAgain:false};},
  async hasStartedLocationUpdatesAsync(){return false;},
  async startLocationUpdatesAsync(){throw new Error('Фоновая геолокация браузером не поддерживается как в нативном приложении.');},
  async stopLocationUpdatesAsync(){return undefined;}
};
export const ImagePicker={
  async getCameraPermissionsAsync(){return{status:'unavailable',granted:false,canAskAgain:false};},
  async requestCameraPermissionsAsync(){return{status:'unavailable',granted:false,canAskAgain:false};},
  async requestMediaLibraryPermissionsAsync(){return{status:'unavailable',granted:false,canAskAgain:false};},
  async launchCameraAsync(){return{canceled:true,assets:[]};},
  async launchImageLibraryAsync(){return{canceled:true,assets:[]};}
};
export const ImageManipulator={SaveFormat:Object.freeze({JPEG:'jpeg',PNG:'png',WEBP:'webp'}),async manipulateAsync(){throw new Error('Обработка фотографий через мобильный модуль недоступна в браузере.');}};
export const Notifications={
  AndroidImportance:Object.freeze({DEFAULT:3,HIGH:4,MAX:5}),setNotificationHandler(){},async setNotificationChannelAsync(){return undefined;},
  async getPermissionsAsync(){const status=typeof window!=='undefined'&&'Notification'in window?window.Notification.permission:'unavailable';return{status,granted:status==='granted',canAskAgain:status==='default'};},
  async requestPermissionsAsync(){if(typeof window==='undefined'||!('Notification'in window))return{status:'unavailable',granted:false};const status=await window.Notification.requestPermission();return{status,granted:status==='granted'};},
  async getExpoPushTokenAsync(){throw new Error('Нативный Expo push-token не используется в веб-версии.');},
  addNotificationResponseReceivedListener(){return{remove(){}};},addNotificationReceivedListener(){return{remove(){}};}
};
export const Device={isDevice:false,brand:'Browser',manufacturer:null,modelName:null};
export const TaskManager={defineTask(){},isTaskDefined(){return false;},async isAvailableAsync(){return false;}};
const silent={volume:0,loop:false,play(){},pause(){},seekTo(){},remove(){}};
export function useAudioPlayer(){const player=useRef(silent);return player.current;}
