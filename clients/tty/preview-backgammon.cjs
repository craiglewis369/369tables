
const { renderBackgammon } = require('./tui/screens/backgammon.cjs');
const board = Array(24).fill(0);
Object.assign(board, {0:-2,5:5,7:3,11:-5,12:5,16:-3,18:-5,23:2});
const game = {
  board, turn:0, seat:0, status:'active', bar:[0,0], off:[0,0], dice:[4,1],
  players:[{name:'Kelli'}, {name:'Guest'}], checkerValues:[5000,1000],
  legal:[[6,2],[8,4],[13,9],[24,20],[6,5],[8,7],[24,23]].map(([a,b])=>({from:a-1,to:b-1,die:a-b}))
};
const cols = process.stdout.columns || 115;
console.log(renderBackgammon({game,viewMode:'values',selectedMove:2,statusLine:'Offline sample',chat:[]},
  {cols,rows:Math.max(20,(process.stdout.rows || 25)-1),theme:'Midnight',ascii:true}));
