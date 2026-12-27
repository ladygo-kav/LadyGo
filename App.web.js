import React from 'react';
import { View, Text, TouchableOpacity } from 'react-native';
import LadyGoApp from './src/LadyGoApp';
import './src/web.css';

const LADYGO_APK_URL = 'https://github.com/ladygo-kav/LadyGo/releases/latest/download/LadyGo.apk';

class LadyGoWebErrorBoundary extends React.Component {
 constructor(props){super(props);this.state={error:null};}
 static getDerivedStateFromError(error){return{error};}
 componentDidCatch(error,info){console.error('LadyGo web render failed:',error,info?.componentStack||'');}
 render(){
  if(this.state.error)return <View style={{flex:1,minHeight:'100%',justifyContent:'center',alignItems:'center',padding:24,backgroundColor:'#F7F7F2'}}>
   <View style={{width:'100%',maxWidth:480,padding:24,borderRadius:20,backgroundColor:'#FFFFFF',borderWidth:1,borderColor:'#E1E9E2',gap:12}}>
    <Text style={{color:'#13834B',fontWeight:'900',fontSize:24}}>LadyGo</Text><Text style={{color:'#17231C',fontWeight:'800',fontSize:18}}>Не удалось открыть LadyGo</Text>
    <Text style={{color:'#68756D',fontSize:13}}>{String(this.state.error?.message||this.state.error)}</Text>
    <TouchableOpacity onPress={()=>window.location.reload()} style={{minHeight:48,borderRadius:12,backgroundColor:'#13834B',alignItems:'center',justifyContent:'center'}}><Text style={{color:'#FFFFFF',fontWeight:'800'}}>Перезагрузить</Text></TouchableOpacity>
   </View></View>;
  return this.props.children;
 }
}
function LadyGoDownloadBanner(){
 return <View accessibilityRole="header" style={{width:'100%',minHeight:50,backgroundColor:'#0E6D3D',flexDirection:'row',alignItems:'center',justifyContent:'center',gap:12,paddingHorizontal:14,paddingVertical:6,flexWrap:'wrap'}}>
  <Text style={{color:'#FFFFFF',fontSize:12,fontWeight:'700'}}>LadyGo для Android</Text>
  <TouchableOpacity
   className="ladygo-download-cta"
   accessibilityRole="link"
   accessibilityLabel="Скачать приложение LadyGo для Android"
   onPress={()=>{if(typeof window!=='undefined')window.location.assign(LADYGO_APK_URL);}}
   style={{minHeight:48,paddingHorizontal:15,borderRadius:10,backgroundColor:'#FFFFFF',alignItems:'center',justifyContent:'center'}}
  ><Text style={{color:'#0E6D3D',fontSize:12,fontWeight:'900'}}>Скачать приложение <Text className="ladygo-download-arrow">↓</Text></Text></TouchableOpacity>
 </View>;
}
export default function LadyGoWebRoot(){
 React.useEffect(()=>{if(typeof navigator!=='undefined'&&'serviceWorker'in navigator)navigator.serviceWorker.register('/sw.js').catch(e=>console.warn('LadyGo service worker failed:',e?.message||e));},[]);
 return <View style={{flex:1,minHeight:'100dvh',width:'100%',backgroundColor:'#F7F7F2'}}>
  <View style={{position:'sticky',top:0,zIndex:1000,width:'100%'}}><LadyGoDownloadBanner/></View>
  <View style={{flex:1,minHeight:'calc(100dvh - 50px)',width:'100%'}}>
   <LadyGoWebErrorBoundary><LadyGoApp/></LadyGoWebErrorBoundary>
  </View>
 </View>;
}
